#include "indicator.h"

#include <stdint.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_timer.h"

#include "led.h"

static const char *TAG = "indicator";

#define TICK_MS            20
#define FLASH_MS           500
#define BLINK_PERIOD_MS    1000

typedef struct { uint8_t r, g, b; } rgb_t;

static const rgb_t COLOR_OFF        = {  0,  0,  0 };
static const rgb_t STATUS_RED       = { 10,  0,  0 };
static const rgb_t STATUS_CYAN      = {  0,  8,  8 };

static const struct {
    const char *label;
    rgb_t       color;
} k_gesture_colors[] = {
    { "open_palm",     { 48, 48, 48 } },
    { "fist",          { 64,  8, 24 } },
    { "thumbs_up",     {  0, 64,  0 } },
    { "thumb_down",    { 64, 20,  0 } },
    { "thumb_right",   {  0,  0, 64 } },
    { "thumb_left",    { 40,  0, 64 } },
    { "one_finger_up", { 56, 40,  0 } },
};

static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static bool    s_broker_connected = false;
static bool    s_pipeline_online  = false;
static rgb_t   s_flash_color;
static int64_t s_flash_start_us   = -1;

void indicator_set_broker_connected(bool connected)
{
    taskENTER_CRITICAL(&s_lock);
    s_broker_connected = connected;
    if (!connected) {
        s_pipeline_online = false;
    }
    taskEXIT_CRITICAL(&s_lock);
}

void indicator_set_pipeline_online(bool online)
{
    taskENTER_CRITICAL(&s_lock);
    s_pipeline_online = online;
    taskEXIT_CRITICAL(&s_lock);
    ESP_LOGI(TAG, "pipeline is %s -> background %s", online ? "online" : "offline",
             online ? "solid cyan" : "solid red");
}

bool indicator_flash_gesture(const char *label)
{
    for (size_t i = 0; i < sizeof(k_gesture_colors) / sizeof(k_gesture_colors[0]); i++) {
        if (strcmp(label, k_gesture_colors[i].label) == 0) {
            taskENTER_CRITICAL(&s_lock);
            s_flash_color    = k_gesture_colors[i].color;
            s_flash_start_us = esp_timer_get_time();
            taskEXIT_CRITICAL(&s_lock);
            return true;
        }
    }
    return false;
}

static rgb_t background_color(bool broker_connected, bool pipeline_online, int64_t now_ms)
{
    if (!broker_connected) {
        bool on = (now_ms % BLINK_PERIOD_MS) < (BLINK_PERIOD_MS / 2);
        return on ? STATUS_CYAN : COLOR_OFF;
    }
    if (!pipeline_online) {
        return STATUS_RED;
    }
    return STATUS_CYAN;
}

static void indicator_task(void *arg)
{
    rgb_t last = { 1, 1, 1 };
    TickType_t wake = xTaskGetTickCount();

    while (true) {
        int64_t now_us = esp_timer_get_time();

        taskENTER_CRITICAL(&s_lock);
        bool    broker   = s_broker_connected;
        bool    pipeline = s_pipeline_online;
        rgb_t   flash    = s_flash_color;
        int64_t start_us = s_flash_start_us;
        taskEXIT_CRITICAL(&s_lock);

        rgb_t color = background_color(broker, pipeline, now_us / 1000);

        if (start_us >= 0 && (now_us - start_us) / 1000 < FLASH_MS) {
            color = flash;
        }

        if (color.r != last.r || color.g != last.g || color.b != last.b) {
            esp_err_t err = led_set_rgb(color.r, color.g, color.b);
            if (err != ESP_OK) {
                ESP_LOGW(TAG, "LED update failed: %s", esp_err_to_name(err));
            }
            last = color;
        }

        vTaskDelayUntil(&wake, pdMS_TO_TICKS(TICK_MS));
    }
}

esp_err_t indicator_start(void)
{
    BaseType_t ok = xTaskCreate(indicator_task, "indicator", 3072, NULL, 5, NULL);
    if (ok != pdPASS) {
        ESP_LOGE(TAG, "could not create indicator task");
        return ESP_FAIL;
    }
    ESP_LOGI(TAG, "LED indicator running (blinking cyan until MQTT connects)");
    return ESP_OK;
}
