/* Based on Lab 4 */
#include "wifi_station.h"

#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/event_groups.h"

#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_log.h"

#include "credentials.h"

static const char *TAG = "wifi";

#define WIFI_CONNECTED_BIT BIT0
#define WIFI_FAIL_BIT      BIT1

#define WIFI_CONNECT_TIMEOUT_MS 30000

#define WIFI_MAX_RETRY 10

static EventGroupHandle_t s_wifi_events;
static esp_netif_t       *s_sta_netif;
static int                s_retry_count;
static esp_ip4_addr_t     s_ip_addr;

static void wifi_event_handler(void *arg, esp_event_base_t base,
                               int32_t event_id, void *event_data)
{
    if (base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        ESP_LOGI(TAG, "station started, associating with \"%s\"", WIFI_SSID);
        esp_wifi_connect();

    } else if (base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *d =
            (const wifi_event_sta_disconnected_t *)event_data;

        s_retry_count++;

        int delay_ms = 500 << (s_retry_count > 4 ? 4 : s_retry_count - 1);
        if (delay_ms > 8000) {
            delay_ms = 8000;
        }

        ESP_LOGW(TAG, "disconnected (reason=%d), retry %d in %d ms",
                 d->reason, s_retry_count, delay_ms);

        if (s_retry_count == WIFI_MAX_RETRY) {
            ESP_LOGE(TAG, "%d failed attempts. Check WIFI_SSID / WIFI_PASSWORD "
                          "in credentials.h. Still retrying in background.",
                     WIFI_MAX_RETRY);
            xEventGroupSetBits(s_wifi_events, WIFI_FAIL_BIT);
        }

        xEventGroupClearBits(s_wifi_events, WIFI_CONNECTED_BIT);
        vTaskDelay(pdMS_TO_TICKS(delay_ms));
        esp_wifi_connect();

    } else if (base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *e = (const ip_event_got_ip_t *)event_data;

        s_ip_addr = e->ip_info.ip;
        s_retry_count = 0;

        ESP_LOGI(TAG, "got IP " IPSTR " (gw " IPSTR ", mask " IPSTR ")",
                 IP2STR(&e->ip_info.ip), IP2STR(&e->ip_info.gw),
                 IP2STR(&e->ip_info.netmask));

        xEventGroupClearBits(s_wifi_events, WIFI_FAIL_BIT);
        xEventGroupSetBits(s_wifi_events, WIFI_CONNECTED_BIT);
    }
}

esp_err_t wifi_station_connect(void)
{
    s_wifi_events = xEventGroupCreate();
    if (s_wifi_events == NULL) {
        return ESP_ERR_NO_MEM;
    }

    ESP_ERROR_CHECK(esp_netif_init());

    ESP_ERROR_CHECK(esp_event_loop_create_default());

    s_sta_netif = esp_netif_create_default_wifi_sta();
    if (s_sta_netif == NULL) {
        return ESP_FAIL;
    }

    wifi_init_config_t init_cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init_cfg));

    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL, NULL));

    wifi_config_t sta_cfg = {
        .sta = {
            .threshold.authmode = WIFI_AUTH_WPA_PSK,
            .pmf_cfg = {
                .capable  = true,
                .required = false,
            },
        },
    };

    strncpy((char *)sta_cfg.sta.ssid, WIFI_SSID, sizeof(sta_cfg.sta.ssid));
    strncpy((char *)sta_cfg.sta.password, WIFI_PASSWORD,
            sizeof(sta_cfg.sta.password));

    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &sta_cfg));
    ESP_ERROR_CHECK(esp_wifi_start());

    ESP_LOGI(TAG, "waiting up to %d s for an IP address...",
             WIFI_CONNECT_TIMEOUT_MS / 1000);

    EventBits_t bits = xEventGroupWaitBits(
        s_wifi_events, WIFI_CONNECTED_BIT | WIFI_FAIL_BIT,
        pdFALSE, pdFALSE, pdMS_TO_TICKS(WIFI_CONNECT_TIMEOUT_MS));

    if (bits & WIFI_CONNECTED_BIT) {
        char ip[16];
        wifi_get_ip_str(ip, sizeof(ip));
        ESP_LOGI(TAG, "Wi-Fi connected, IP %s", ip);
        return ESP_OK;
    }
    if (bits & WIFI_FAIL_BIT) {
        return ESP_FAIL;
    }
    ESP_LOGE(TAG, "timed out waiting for an IP address");
    return ESP_ERR_TIMEOUT;
}

esp_err_t wifi_get_ip_str(char *dst, size_t n)
{
    if (dst == NULL || n == 0) {
        return ESP_ERR_INVALID_ARG;
    }
    if (s_ip_addr.addr == 0) {
        dst[0] = '\0';
        return ESP_ERR_INVALID_STATE;
    }
    esp_ip4addr_ntoa(&s_ip_addr, dst, (int)n);
    return ESP_OK;
}
