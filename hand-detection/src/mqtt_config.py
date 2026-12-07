BROKER_HOST = "broker.hivemq.com"

BROKER_PORT = 1883

KEEPALIVE = 60


USERNAME = "rishir"

GESTURE_TOPIC_SUFFIX = "gesture"
STATUS_TOPIC_SUFFIX = "gesture/status"


def topic(suffix):
    return f"{USERNAME}/{suffix}"


if USERNAME in ("", "your_usc_username"):
    raise SystemExit(
        "mqtt_config.py: USERNAME is not set. Set it to the shared topic "
        "prefix your team agreed on, e.g. USERNAME = \"rishir\"."
    )
