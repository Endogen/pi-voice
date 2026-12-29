package com.pivoice.app;

/** Pure-Java check for the only terminal the page may ask Termux to show. */
final class TerminalTarget {
    private TerminalTarget() {}

    /** Returns "" to just open Termux, a fixed tmux session name, or null to refuse. */
    static String session(String value) {
        if (value == null || value.isEmpty()) return "";
        // Only the native host's own sessions: "pi-voice" or "pi-voice-" + 8 hex.
        return value.matches("pi-voice(-[a-f0-9]{8})?") ? value : null;
    }

    /** Fixed tmux arguments: no shell, no user-controlled options. */
    static String[] attachArguments(String session) {
        return new String[] {"-L", "pi-voice-native", "attach-session", "-t", "=" + session};
    }
}
