#pragma once

#include <stdbool.h>
#include "esp_err.h"

esp_err_t indicator_start(void);

void indicator_set_broker_connected(bool connected);

void indicator_set_pipeline_online(bool online);

bool indicator_flash_gesture(const char *label);
