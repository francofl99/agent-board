#!/bin/sh
set -e
# Runs Agent Board in headless remote-node mode (intended for secondary machines/servers
# connected over Tailscale). Skips Slack/Jira watchers and Google Calendar sync, and prints
# the Tailscale URL + Bearer token needed to register this host on your main Mac.
export AGENT_BOARD_NODE=1
exec npm --prefix server run serve
