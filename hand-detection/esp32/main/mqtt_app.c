/* Based on Lab 4 */
#include "mqtt_app.h"

#include <stdio.h>
#include <string.h>
#include <inttypes.h>

#include "mqtt_client.h"
#include "esp_log.h"

#include "credentials.h"
#include "indicator.h"
#include "cJSON.h"

static const char *TAG = "mqtt";

#define TOPIC_MAX 96

#define PAYLOAD_MAX 32

#define GESTURE_PAYLOAD_MAX 256

static esp_mqtt_client_handle_t s_client;

static char s_status_topic[TOPIC_MAX];

char *topic_buf(char *dst, size_t n, const char *suffix)
{
    snprintf(dst, n, "%s/%s", MQTT_USERNAME, suffix);
    return dst;
}

static bool topic_matches(esp_mqtt_event_handle_t event,
                          const char *suffix)
{
    char expected[TOPIC_MAX];
    topic_buf(expected, sizeof(expected), suffix);

    size_t len = strlen(expected);

    if (event->topic_len != (int)len) {
        return false;
    }
    return strncmp(event->topic, expected, len) == 0;
}

static int copy_payload(esp_mqtt_event_handle_t event,
                        char *dst, size_t n)
{
    int len = event->data_len;

    if (len < 0) {
        len = 0;
    }
    if (len > (int)n - 1) {
        ESP_LOGW(TAG, "payload of %d bytes truncated to %d", len, (int)n - 1);
        len = (int)n - 1;
    }

    memcpy(dst, event->data, (size_t)len);
    dst[len] = '\0';
    return len;
}

static void mqtt_event_handler(void *handler_args, esp_event_base_t base,
                               int32_t event_id, void *event_data)
{
    esp_mqtt_event_handle_t event = (esp_mqtt_event_handle_t)event_data;

    char topic[TOPIC_MAX];

    switch ((esp_mqtt_event_id_t)event_id) {

    case MQTT_EVENT_CONNECTED:
        indicator_set_broker_connected(true);
        ESP_LOGI(TAG, "MQTT connected to %s as \"%s-esp32\"",
                 MQTT_BROKER_URI, MQTT_USERNAME);

        esp_mqtt_client_publish(s_client,
                                topic_buf(topic, sizeof(topic), "esp32/status"),
                                "online",
                                0,
                                1,
                                1);
        ESP_LOGI(TAG, "published \"online\" (retained) to %s", topic);

        esp_mqtt_client_subscribe(s_client, topic_buf(topic, sizeof(topic), "gesture"), 1);
        ESP_LOGI(TAG, "subscribing to %s", topic);
        esp_mqtt_client_subscribe(s_client, topic_buf(topic, sizeof(topic), "gesture/status"), 1);
        ESP_LOGI(TAG, "subscribing to %s", topic);
        break;

    case MQTT_EVENT_DATA:
        ESP_LOGI(TAG, "message on \"%.*s\": \"%.*s\"",
                 event->topic_len, event->topic,
                 event->data_len, event->data);

        if (topic_matches(event, "gesture")) {
            char payload[GESTURE_PAYLOAD_MAX];
            copy_payload(event, payload, sizeof(payload));

            cJSON *root = cJSON_Parse(payload);
            const cJSON *label = root ? cJSON_GetObjectItemCaseSensitive(root, "label") : NULL;
            const cJSON *conf  = root ? cJSON_GetObjectItemCaseSensitive(root, "confidence") : NULL;

            if (cJSON_IsString(label) && label->valuestring != NULL) {
                if (indicator_flash_gesture(label->valuestring)) {
                    ESP_LOGI(TAG, "gesture %s (confidence %.2f) -> flash",
                             label->valuestring, cJSON_IsNumber(conf) ? conf->valuedouble : 0.0);
                } else {
                    ESP_LOGW(TAG, "unknown gesture label \"%s\" - no flash", label->valuestring);
                }
            } else {
                ESP_LOGW(TAG, "ignoring gesture message that isn't JSON with a \"label\"");
            }
            cJSON_Delete(root);
        }

        if (topic_matches(event, "gesture/status")) {
            char payload[PAYLOAD_MAX];
            copy_payload(event, payload, sizeof(payload));

            if (strcmp(payload, "online") == 0) {
                indicator_set_pipeline_online(true);
            } else if (strcmp(payload, "offline") == 0) {
                indicator_set_pipeline_online(false);
            } else {
                ESP_LOGW(TAG, "unexpected status \"%s\" - ignored", payload);
            }
        }
        break;

    case MQTT_EVENT_DISCONNECTED:
        indicator_set_broker_connected(false);
        ESP_LOGW(TAG, "MQTT disconnected; esp-mqtt will retry");
        break;

    case MQTT_EVENT_SUBSCRIBED:
        ESP_LOGI(TAG, "subscribed, msg_id=%d", event->msg_id);
        break;

    case MQTT_EVENT_PUBLISHED:
        ESP_LOGI(TAG, "publish acknowledged, msg_id=%d", event->msg_id);
        break;

    case MQTT_EVENT_ERROR:
        ESP_LOGE(TAG, "MQTT error, type=%d", event->error_handle->error_type);
        if (event->error_handle->error_type == MQTT_ERROR_TYPE_TCP_TRANSPORT) {
            ESP_LOGE(TAG, "  transport: esp_err=0x%x, sock_errno=%d",
                     event->error_handle->esp_tls_last_esp_err,
                     event->error_handle->esp_transport_sock_errno);
        } else if (event->error_handle->error_type ==
                   MQTT_ERROR_TYPE_CONNECTION_REFUSED) {
            ESP_LOGE(TAG, "  broker refused the connection, code=%d",
                     event->error_handle->connect_return_code);
        }
        break;

    default:
        ESP_LOGD(TAG, "unhandled MQTT event id=%" PRId32, event_id);
        break;
    }
}

esp_err_t mqtt_app_start(void)
{
    static char client_id[64];
    snprintf(client_id, sizeof(client_id), "%s-esp32", MQTT_USERNAME);

    topic_buf(s_status_topic, sizeof(s_status_topic), "esp32/status");

    const esp_mqtt_client_config_t cfg = {
        .broker = {
            .address = {
                .uri = MQTT_BROKER_URI,
            },
        },
        .credentials = {
            .client_id = client_id,
        },
        .session = {
            .keepalive = 60,

            .last_will = {
                .topic   = s_status_topic,
                .msg     = "offline",
                .msg_len = 0,
                .qos     = 1,
                .retain  = true,
            },
        },
    };

    s_client = esp_mqtt_client_init(&cfg);
    if (s_client == NULL) {
        ESP_LOGE(TAG, "esp_mqtt_client_init failed (check MQTT_BROKER_URI)");
        return ESP_FAIL;
    }

    esp_err_t err = esp_mqtt_client_register_event(
        s_client, ESP_EVENT_ANY_ID, mqtt_event_handler, NULL);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "register_event failed: %s", esp_err_to_name(err));
        return err;
    }

    err = esp_mqtt_client_start(s_client);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_mqtt_client_start failed: %s", esp_err_to_name(err));
        return err;
    }

    ESP_LOGI(TAG, "connecting to %s ...", MQTT_BROKER_URI);
    return ESP_OK;
}
