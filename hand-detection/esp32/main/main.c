/* Based on Lab 4 */
#include <stdio.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "nvs_flash.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_err.h"

#include "credentials.h"
#include "wifi_station.h"
#include "led.h"
#include "mqtt_app.h"
#include "indicator.h"

static const char *TAG = "main";

static void check_credentials(void)
{
    if (strcmp(MQTT_USERNAME, "your_usc_username") == 0) {
        ESP_LOGE(TAG, "=====================================================");
        ESP_LOGE(TAG, "MQTT_USERNAME is still the placeholder!");
        ESP_LOGE(TAG, "Edit main/credentials.h and set it to your USC");
        ESP_LOGE(TAG, "username (lowercase).  Until you do, you will be");
        ESP_LOGE(TAG, "publishing to 'your_usc_username/...' along with");
        ESP_LOGE(TAG, "everyone else who forgot, on a public broker.");
        ESP_LOGE(TAG, "=====================================================");
    }
    if (strcmp(WIFI_SSID, "YOUR_WIFI_SSID") == 0) {
        ESP_LOGE(TAG, "WIFI_SSID is still the placeholder - edit "
                      "main/credentials.h");
    }
}

void app_main(void)
{
    ESP_LOGI(TAG, "GestureSync ESP32 - gesture LED indicator (from EE 250L Lab 04)");
    check_credentials();

    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES ||
        err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_LOGW(TAG, "erasing NVS (%s)", esp_err_to_name(err));
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);

    ESP_ERROR_CHECK(led_init());
    ESP_ERROR_CHECK(indicator_start());

    err = wifi_station_connect();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi failed (%s). Fix credentials.h and reset the "
                      "board. Halting.", esp_err_to_name(err));
        return;
    }

    ESP_ERROR_CHECK(mqtt_app_start());

}
