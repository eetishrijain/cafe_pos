#!/bin/sh
# Starts the print agent and restarts it if it ever stops (macOS / Linux).
cd "$(dirname "$0")"
while true; do node print-agent.js; sleep 5; done
