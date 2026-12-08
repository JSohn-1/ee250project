idf_component_register(
    SRCS "sensor_board.c" "sensor_board.c sensor_board.h"
    INCLUDE_DIRS "."
    REQUIRES
        esp_driver_gpio
        esp_driver_ledc
        driver
        esp_adc
        mqtt
        esp_wifi
        esp_event
        esp_netif
        nvs_flash
        cjson
        led_strip
    EMBED_TXTFILES
        "ca.crt"
        "client.crt"
        "client.key"
)