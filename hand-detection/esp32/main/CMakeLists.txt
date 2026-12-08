# Based on Lab 4
idf_component_register(
    SRCS
        "main.c"
        "wifi_station.c"
        "led.c"
        "mqtt_app.c"
        "indicator.c"
    INCLUDE_DIRS
        "."
    REQUIRES
        nvs_flash
        esp_wifi
        esp_netif
        esp_event
        esp_timer
        esp_driver_rmt
)
