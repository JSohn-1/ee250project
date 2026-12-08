/* Based on Lab 4 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"

esp_err_t mqtt_app_start(void);

char *topic_buf(char *dst, size_t n, const char *suffix);
