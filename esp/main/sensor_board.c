#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "led_strip.h"
#include "mqtt_client.h"
#include "nvs_flash.h"

#include "sensor_board.h"

// --------------------------------------------------
// Configuration
// --------------------------------------------------



// #define MQTT_URI        "mqtts://192.168.3.25:8883"
#define MQTT_URI "mqtt://broker.hivemq.com:1883"

#define COMMAND_TOPIC "rishir/gesture/command"
#define ACK_TOPIC "rishir/gesture/ack"
#define STATUS_TOPIC "rishir/gesture/status"

// Single-color PCB LED connected to GPIO 8.
#define PCB_LED_GPIO GPIO_NUM_8

// ESP32-S3-DevKitC-1 onboard addressable RGB LED:
// v1.0 commonly uses GPIO48; v1.1 commonly uses GPIO38.
#define RGB_LED_GPIO GPIO_NUM_48

#define PCB_LED_CHANNEL LEDC_CHANNEL_0
#define PCB_LED_TIMER LEDC_TIMER_0
#define PWM_RESOLUTION LEDC_TIMER_13_BIT
#define PWM_MAX_DUTY 8191U
#define PCB_LED_FREQ_HZ 5000

#define HEARTBEAT_MS 30000
#define COMMAND_TEXT_LEN 32

static const char* TAG = "GestureSync";

static esp_mqtt_client_handle_t mqtt_client;
static led_strip_handle_t rgb_led;
static QueueHandle_t command_queue;

static volatile bool pcb_led_on = false;
static volatile bool rgb_led_on = false;
static volatile bool mqtt_connected = false;

static int volume_level = 50;
static bool mqtt_started = false;

// --------------------------------------------------
// MQTT TLS certificates
// --------------------------------------------------

extern const uint8_t ca_cert_pem_start[] asm("_binary_ca_crt_start");
extern const uint8_t client_cert_pem_start[] asm("_binary_client_crt_start");
extern const uint8_t client_key_pem_start[] asm("_binary_client_key_start");

// --------------------------------------------------
// Commands
// --------------------------------------------------

typedef enum {
  CMD_NEXT,
  CMD_PREVIOUS,
  CMD_PAUSE,
  CMD_PLAY,
  CMD_LIKED,
  CMD_VOLUME_UP,
  CMD_VOLUME_DOWN,
  CMD_ALERT,
  CMD_ARM,
  CMD_LLM_INFERRED,
  CMD_UNKNOWN
} command_type_t;

typedef struct {
  command_type_t type;
  int volume;
  char command_text[COMMAND_TEXT_LEN];
} command_t;

static command_type_t parse_command(const char* cmd);

// --------------------------------------------------
// LED color definitions
// --------------------------------------------------

typedef struct {
  uint8_t red;
  uint8_t green;
  uint8_t blue;
} led_color_t;

static const led_color_t COLOR_BLUE = {0, 0, 255};
static const led_color_t COLOR_RED = {255, 0, 0};
static const led_color_t COLOR_GREEN = {0, 255, 0};
static const led_color_t COLOR_PURPLE = {255, 0, 255};
static const led_color_t COLOR_ORANGE = {255, 180, 0};
static const led_color_t COLOR_LIGHTBLUE = {0, 100, 255};

// --------------------------------------------------
// PCB LED control (single-color LED using PWM)
// --------------------------------------------------

static void set_pcb_led(int brightness) {
  if (brightness < 0) {
    brightness = 0;
  } else if (brightness > 100) {
    brightness = 100;
  }

  uint32_t duty = ((uint32_t)brightness * PWM_MAX_DUTY) / 100U;

  ESP_ERROR_CHECK(ledc_set_duty(LEDC_LOW_SPEED_MODE, PCB_LED_CHANNEL, duty));

  ESP_ERROR_CHECK(ledc_update_duty(LEDC_LOW_SPEED_MODE, PCB_LED_CHANNEL));

  pcb_led_on = (brightness > 0);
}

// --------------------------------------------------
// Onboard RGB LED control (addressable WS2812 LED)
// --------------------------------------------------

static void set_rgb_led(uint8_t red, uint8_t green, uint8_t blue) {
  ESP_ERROR_CHECK(led_strip_set_pixel(rgb_led, 0, red, green, blue));
  ESP_ERROR_CHECK(led_strip_refresh(rgb_led));

  rgb_led_on = (red != 0 || green != 0 || blue != 0);
}

// --------------------------------------------------
// Combined LED control
//
// The PCB LED is monochrome and only receives brightness.
// The RGB LED receives the selected color, scaled by brightness.
// Color selection is made by execute_command(), not by these
// low-level LED functions.
// --------------------------------------------------

static void set_led(int brightness, led_color_t color) {
  if (brightness < 0) {
    brightness = 0;
  } else if (brightness > 100) {
    brightness = 100;
  }

  set_pcb_led(brightness);

  uint8_t red = (uint8_t)(((uint32_t)color.red * (uint32_t)brightness) / 100U);
  uint8_t green =
      (uint8_t)(((uint32_t)color.green * (uint32_t)brightness) / 100U);
  uint8_t blue =
      (uint8_t)(((uint32_t)color.blue * (uint32_t)brightness) / 100U);

  set_rgb_led(red, green, blue);
}

// --------------------------------------------------
// Hardware initialization
// --------------------------------------------------

static void configure_pcb_led(void) {
  ledc_timer_config_t timer_config = {.speed_mode = LEDC_LOW_SPEED_MODE,
                                      .timer_num = PCB_LED_TIMER,
                                      .duty_resolution = PWM_RESOLUTION,
                                      .freq_hz = PCB_LED_FREQ_HZ,
                                      .clk_cfg = LEDC_AUTO_CLK};

  ESP_ERROR_CHECK(ledc_timer_config(&timer_config));

  ledc_channel_config_t channel_config = {.gpio_num = PCB_LED_GPIO,
                                          .speed_mode = LEDC_LOW_SPEED_MODE,
                                          .channel = PCB_LED_CHANNEL,
                                          .timer_sel = PCB_LED_TIMER,
                                          .duty = 0,
                                          .hpoint = 0};

  ESP_ERROR_CHECK(ledc_channel_config(&channel_config));

  ESP_LOGI(TAG, "PCB LED initialized on GPIO %d", PCB_LED_GPIO);
}

static void configure_rgb_led(void) {
  led_strip_config_t strip_config = {
      .strip_gpio_num = RGB_LED_GPIO,
      .max_leds = 1,
      .led_model = LED_MODEL_WS2812,
      .color_component_format = LED_STRIP_COLOR_COMPONENT_FMT_GRB,
      .flags.invert_out = false};

  led_strip_rmt_config_t rmt_config = {.clk_src = RMT_CLK_SRC_DEFAULT,
                                       .resolution_hz = 10 * 1000 * 1000,
                                       .mem_block_symbols = 64,
                                       .flags.with_dma = false};

  ESP_ERROR_CHECK(
      led_strip_new_rmt_device(&strip_config, &rmt_config, &rgb_led));

  ESP_ERROR_CHECK(led_strip_clear(rgb_led));

  ESP_LOGI(TAG, "Onboard RGB LED initialized on GPIO %d", RGB_LED_GPIO);
}

// --------------------------------------------------
// LED patterns
//
// Each pattern receives a color. Patterns control only
// brightness and timing; they never choose or overwrite color.
// --------------------------------------------------

static void double_flash(led_color_t color) {
  for (int i = 0; i < 2; i++) {
    set_led(100, color);
    vTaskDelay(pdMS_TO_TICKS(120));

    set_led(0, color);
    vTaskDelay(pdMS_TO_TICKS(120));
  }
}

static void long_flash(led_color_t color) {
  set_led(100, color);
  vTaskDelay(pdMS_TO_TICKS(700));
  set_led(0, color);
}

static void slow_pulse(led_color_t color) {
  for (int brightness = 0; brightness <= 100; brightness += 5) {
    set_led(brightness, color);
    vTaskDelay(pdMS_TO_TICKS(50));
  }

  for (int brightness = 100; brightness >= 0; brightness -= 5) {
    set_led(brightness, color);
    vTaskDelay(pdMS_TO_TICKS(50));
  }
}

static void alert_pattern(led_color_t color) {
  for (int i = 0; i < 15; i++) {
    set_led(100, color);
    vTaskDelay(pdMS_TO_TICKS(100));

    set_led(0, color);
    vTaskDelay(pdMS_TO_TICKS(100));
  }

  set_led(0, color);
}

// --------------------------------------------------
// Command parser and MQTT JSON handling
// --------------------------------------------------

static command_type_t parse_command(const char* cmd) {
  if (strcmp(cmd, "NEXT") == 0) return CMD_NEXT;
  if (strcmp(cmd, "PREVIOUS") == 0) return CMD_PREVIOUS;
  if (strcmp(cmd, "PAUSE") == 0) return CMD_PAUSE;
  if (strcmp(cmd, "PLAY") == 0) return CMD_PLAY;
  if (strcmp(cmd, "LIKED") == 0) return CMD_LIKED;
  if (strcmp(cmd, "VOLUME_UP") == 0) return CMD_VOLUME_UP;
  if (strcmp(cmd, "VOLUME_DOWN") == 0) return CMD_VOLUME_DOWN;
  if (strcmp(cmd, "ALERT") == 0) return CMD_ALERT;
  if (strcmp(cmd, "ARM") == 0) return CMD_ARM;
  if (strcmp(cmd, "LLM_INFERRED") == 0) return CMD_LLM_INFERRED;

  return CMD_UNKNOWN;
}

static void handle_mqtt_command(const char* payload, int payload_len) {
  if (payload == NULL || payload_len <= 0) {
    ESP_LOGW(TAG, "Empty MQTT command");
    return;
  }

  char* json_payload = malloc((size_t)payload_len + 1U);
  if (json_payload == NULL) {
    ESP_LOGE(TAG, "Failed to allocate MQTT payload");
    return;
  }

  memcpy(json_payload, payload, (size_t)payload_len);
  json_payload[payload_len] = '\0';

  cJSON* root = cJSON_Parse(json_payload);
  free(json_payload);

  if (root == NULL) {
    ESP_LOGW(TAG, "Invalid MQTT JSON");
    return;
  }

  cJSON* command_item = cJSON_GetObjectItemCaseSensitive(root, "command");
  cJSON* volume_item = cJSON_GetObjectItemCaseSensitive(root, "volume");

  if (!cJSON_IsString(command_item) || command_item->valuestring == NULL) {
    ESP_LOGW(TAG, "MQTT JSON missing valid command field");
    cJSON_Delete(root);
    return;
  }

  command_t cmd = {0};
  cmd.type = parse_command(command_item->valuestring);
  cmd.volume = cJSON_IsNumber(volume_item) ? volume_item->valueint : -1;

  snprintf(cmd.command_text, sizeof(cmd.command_text), "%s",
           command_item->valuestring);

  if (cmd.type == CMD_UNKNOWN) {
    ESP_LOGW(TAG, "Unknown MQTT command: %s", command_item->valuestring);
    cJSON_Delete(root);
    return;
  }

  if (xQueueSend(command_queue, &cmd, 0) != pdTRUE) {
    ESP_LOGW(TAG, "Command queue full; dropped command %s",
             command_item->valuestring);
  } else {
    ESP_LOGI(TAG, "Queued MQTT command: %s", command_item->valuestring);
  }

  cJSON_Delete(root);
}

// --------------------------------------------------
// Command execution and acknowledgments
// --------------------------------------------------

static void publish_acknowledgment(const command_t* cmd) {
  if (!mqtt_connected || mqtt_client == NULL) {
    ESP_LOGW(TAG, "Cannot publish acknowledgment: MQTT disconnected");
    return;
  }

  char ack[128];
  snprintf(ack, sizeof(ack), "{\"command\":\"%s\",\"status\":\"completed\"}",
           cmd->command_text);

  int msg_id = esp_mqtt_client_publish(mqtt_client, ACK_TOPIC, ack, 0, 1, 0);

  if (msg_id >= 0) {
    ESP_LOGI(TAG, "Acknowledgment queued: %s", ack);
  } else {
    ESP_LOGE(TAG, "Failed to queue acknowledgment");
  }
}

static void execute_command(command_t cmd) {
  ESP_LOGI(TAG, "Executing command: %s", cmd.command_text);

  switch (cmd.type) {
    case CMD_NEXT:
    case CMD_PREVIOUS:
      double_flash(COLOR_BLUE);
      break;

    case CMD_PAUSE:
      long_flash(COLOR_RED);
      break;

    case CMD_PLAY:
      double_flash(COLOR_GREEN);
      break;

    case CMD_LIKED:
      slow_pulse(COLOR_PURPLE);
      break;

    case CMD_VOLUME_UP:
      if (cmd.volume >= 0) {
        volume_level = cmd.volume;
      } else {
        volume_level += 10;
      }

      if (volume_level > 100) {
        volume_level = 100;
      }

      set_led(volume_level, COLOR_ORANGE);
      break;

    case CMD_VOLUME_DOWN:
      if (cmd.volume >= 0) {
        volume_level = cmd.volume;
      } else {
        volume_level -= 10;
      }

      if (volume_level < 0) {
        volume_level = 0;
      }

      set_led(volume_level, COLOR_ORANGE);
      break;

    case CMD_ALERT:
    case CMD_ARM:
      alert_pattern(COLOR_RED);
      break;

    case CMD_LLM_INFERRED:
      slow_pulse(COLOR_LIGHTBLUE);
      break;

    default:
      ESP_LOGW(TAG, "Unknown command type");
      return;
  }

  publish_acknowledgment(&cmd);
}

// --------------------------------------------------
// MQTT event handler
// --------------------------------------------------

static void mqtt_event_handler(void* handler_args, esp_event_base_t base,
                               int32_t event_id, void* event_data) {
  (void)handler_args;
  (void)base;

  esp_mqtt_event_handle_t event = event_data;

  switch (event_id) {
    case MQTT_EVENT_CONNECTED:
      mqtt_connected = true;
      ESP_LOGI(TAG, "MQTT connected");

      esp_mqtt_client_subscribe(mqtt_client, COMMAND_TOPIC, 0);
      break;

    case MQTT_EVENT_DATA:
      if (event->topic != NULL &&
          event->topic_len == (int)strlen(COMMAND_TOPIC) &&
          strncmp(event->topic, COMMAND_TOPIC, (size_t)event->topic_len) == 0) {
        handle_mqtt_command(event->data, event->data_len);
      }
      break;

    case MQTT_EVENT_DISCONNECTED:
      mqtt_connected = false;
      ESP_LOGW(TAG, "MQTT disconnected");
      break;

    case MQTT_EVENT_ERROR:
      ESP_LOGE(TAG, "MQTT transport error");
      if (event->error_handle != NULL) {
        ESP_LOGE(TAG, "MQTT error type: %d", event->error_handle->error_type);
        if (event->error_handle->esp_tls_last_esp_err != ESP_OK) {
          ESP_LOGE(TAG, "ESP-TLS error: 0x%x",
                   event->error_handle->esp_tls_last_esp_err);
        }
        if (event->error_handle->esp_tls_stack_err != 0) {
          ESP_LOGE(TAG, "TLS stack error: 0x%x",
                   event->error_handle->esp_tls_stack_err);
        }
        if (event->error_handle->esp_transport_sock_errno != 0) {
          ESP_LOGE(TAG, "Socket errno: %d",
                   event->error_handle->esp_transport_sock_errno);
        }
      }
      break;

    default:
      break;
  }
}

// --------------------------------------------------
// MQTT initialization
// --------------------------------------------------

static void start_mqtt(void) {
  if (mqtt_started) {
    return;
  }

  // esp_mqtt_client_config_t mqtt_cfg = {
  //     .broker.address.uri = MQTT_URI,
  //     .broker.verification.certificate =
  //         (const char *)ca_cert_pem_start,

  //     // Preserved from the supplied working configuration.
  //     .broker.verification.skip_cert_common_name_check = true,

  //     .credentials.authentication.certificate =
  //         (const char *)client_cert_pem_start,
  //     .credentials.authentication.key =
  //         (const char *)client_key_pem_start
  // };

  esp_mqtt_client_config_t mqtt_cfg = {
      .broker.address.uri = MQTT_URI,
  };

  mqtt_client = esp_mqtt_client_init(&mqtt_cfg);
  if (mqtt_client == NULL) {
    ESP_LOGE(TAG, "Failed to initialize MQTT client");
    return;
  }

  ESP_ERROR_CHECK(esp_mqtt_client_register_event(mqtt_client, ESP_EVENT_ANY_ID,
                                                 mqtt_event_handler, NULL));

  esp_err_t err = esp_mqtt_client_start(mqtt_client);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "Failed to start MQTT client: %s", esp_err_to_name(err));
    esp_mqtt_client_destroy(mqtt_client);
    mqtt_client = NULL;
    return;
  }

  mqtt_started = true;
}

// --------------------------------------------------
// Wi-Fi event handler
// --------------------------------------------------

static void wifi_event_handler(void* arg, esp_event_base_t event_base,
                               int32_t event_id, void* event_data) {
  (void)arg;
  (void)event_data;

  if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
    esp_wifi_connect();

  } else if (event_base == WIFI_EVENT &&
             event_id == WIFI_EVENT_STA_DISCONNECTED) {
    mqtt_connected = false;
    ESP_LOGW(TAG, "Wi-Fi disconnected; reconnecting");
    esp_wifi_connect();

  } else if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
    ESP_LOGI(TAG, "Wi-Fi connected");
    start_mqtt();
  }
}

static void configure_wifi(void) {
  ESP_ERROR_CHECK(esp_netif_init());
  ESP_ERROR_CHECK(esp_event_loop_create_default());

  ESP_ERROR_CHECK(esp_netif_create_default_wifi_sta() == NULL ? ESP_FAIL
                                                              : ESP_OK);

  wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
  ESP_ERROR_CHECK(esp_wifi_init(&cfg));

  ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID,
                                             wifi_event_handler, NULL));

  ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP,
                                             wifi_event_handler, NULL));

  wifi_config_t wifi_config = {
      .sta = {.ssid = WIFI_SSID,
              .password = WIFI_PASSWORD,
              .threshold.authmode = WIFI_AUTH_WPA2_PSK}};

  ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
  ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi_config));
  ESP_ERROR_CHECK(esp_wifi_start());
}

// --------------------------------------------------
// Command processing task
// --------------------------------------------------

static void command_task(void* arg) {
  (void)arg;

  command_t cmd;

  while (1) {
    if (xQueueReceive(command_queue, &cmd, portMAX_DELAY) == pdTRUE) {
      execute_command(cmd);
    }
  }
}

// --------------------------------------------------
// Heartbeat task
// --------------------------------------------------

static void heartbeat_task(void* arg) {
  (void)arg;

  char status[160];

  while (1) {
    vTaskDelay(pdMS_TO_TICKS(HEARTBEAT_MS));

    if (!mqtt_connected || mqtt_client == NULL) {
      continue;
    }

    snprintf(status, sizeof(status),
             "{\"status\":\"online\","
             "\"pcb_led\":%s,"
             "\"rgb_led\":%s,"
             "\"led\":%s,"
             "\"volume\":%d}",
             pcb_led_on ? "true" : "false", rgb_led_on ? "true" : "false",
             (pcb_led_on || rgb_led_on) ? "true" : "false", volume_level);

    int msg_id =
        esp_mqtt_client_publish(mqtt_client, STATUS_TOPIC, status, 0, 0, 0);

    if (msg_id >= 0) {
      ESP_LOGI(TAG, "Heartbeat queued: %s", status);
    } else {
      ESP_LOGE(TAG, "Failed to queue heartbeat");
    }
  }
}

// --------------------------------------------------
// Main application
// --------------------------------------------------

void app_main(void) {
  esp_err_t ret = nvs_flash_init();

  if (ret == ESP_ERR_NVS_NO_FREE_PAGES ||
      ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    ESP_ERROR_CHECK(nvs_flash_erase());
    ret = nvs_flash_init();
  }
  ESP_ERROR_CHECK(ret);

  command_queue = xQueueCreate(10, sizeof(command_t));
  ESP_ERROR_CHECK(command_queue == NULL ? ESP_ERR_NO_MEM : ESP_OK);

  configure_pcb_led();
  configure_rgb_led();

  // Startup test: both LEDs flash orange three times.
  for (int i = 0; i < 3; i++) {
    set_led(100, COLOR_ORANGE);
    vTaskDelay(pdMS_TO_TICKS(200));

    set_led(0, COLOR_ORANGE);
    vTaskDelay(pdMS_TO_TICKS(200));
  }

  xTaskCreate(command_task, "command_task", 4096, NULL, 5, NULL);
  xTaskCreate(heartbeat_task, "heartbeat_task", 4096, NULL, 4, NULL);

  configure_wifi();

  ESP_LOGI(TAG, "GestureSync ESP32 initialized");
}
