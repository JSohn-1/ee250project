import json
import time

import paho.mqtt.client as mqtt

try:
    from src import mqtt_config as config
except ImportError:
    import mqtt_config as config

CLIENT_ID = f"{config.USERNAME}-gesture-pub"

GESTURE_TOPIC = config.topic(config.GESTURE_TOPIC_SUFFIX)
STATUS_TOPIC = config.topic(config.STATUS_TOPIC_SUFFIX)

GESTURE_QOS = 1
STATUS_QOS = 1

_client = None


def on_connect(client, userdata, flags, reason_code, properties):
    if reason_code == 0:
        print(f"[gesture_output] connected to {config.BROKER_HOST} (reason code {reason_code})")
        client.publish(STATUS_TOPIC, "online", qos=STATUS_QOS, retain=True)
        print(f"[gesture_output] published 'online' (retained) -> {STATUS_TOPIC}")
    else:
        print(f"[gesture_output] CONNECTION FAILED: {reason_code}")


def on_disconnect(client, userdata, disconnect_flags, reason_code, properties):
    if reason_code != 0:
        print(f"[gesture_output] unexpected disconnect ({reason_code}); paho will retry")


def start():
    global _client
    if _client is not None:
        return _client

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=CLIENT_ID)
    client.on_connect = on_connect
    client.on_disconnect = on_disconnect

    client.will_set(STATUS_TOPIC, "offline", qos=STATUS_QOS, retain=True)

    print(f"[gesture_output] connecting to {config.BROKER_HOST}:{config.BROKER_PORT} "
          f"as '{CLIENT_ID}' ...")
    client.connect_async(host=config.BROKER_HOST, port=config.BROKER_PORT,
                         keepalive=config.KEEPALIVE)
    client.loop_start()

    _client = client
    return client


def emit_gesture(label, confidence, timestamp=None):
    if timestamp is None:
        timestamp = time.time()
    payload = {"label": label, "confidence": round(float(confidence), 4),
               "timestamp": timestamp}

    if _client is None or not _client.is_connected():
        print(f"[gesture_output] NOT CONNECTED - dropped '{label}' "
              f"(confidence={confidence:.2f})")
        return payload

    _client.publish(GESTURE_TOPIC, json.dumps(payload), qos=GESTURE_QOS, retain=False)
    print(f"[gesture_output] published '{label}' (confidence={confidence:.2f}) -> {GESTURE_TOPIC}")
    return payload


def close():
    global _client
    if _client is None:
        return
    if _client.is_connected():
        info = _client.publish(STATUS_TOPIC, "offline", qos=STATUS_QOS, retain=True)
        try:
            info.wait_for_publish(timeout=2)
        except (RuntimeError, ValueError):
            pass
    _client.disconnect()
    _client.loop_stop()
    _client = None
    print("[gesture_output] disconnected")
