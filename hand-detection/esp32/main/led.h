/* Based on Lab 4 */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

#ifndef LED_GPIO
#define LED_GPIO 48
#endif

esp_err_t led_init(void);

esp_err_t led_set_rgb(uint8_t r, uint8_t g, uint8_t b);
