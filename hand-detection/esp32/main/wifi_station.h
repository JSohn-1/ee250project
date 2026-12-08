/* Based on Lab 4 */
#pragma once

#include <stddef.h>
#include "esp_err.h"

esp_err_t wifi_station_connect(void);

esp_err_t wifi_get_ip_str(char *dst, size_t n);
