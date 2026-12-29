package com.pivoice.app;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Pure-Java checks for "Pi replied" broadcasts from the extension in Termux. */
final class ReplyAlerts {
    static final long MAX_AGE_MS = 10 * 60 * 1000L;
    static final int MAX_TITLE = 120, MAX_TEXT = 400;
    private ReplyAlerts() {}

    /** HMAC-SHA256 with the bridge token over all fields, as lowercase hex. */
    static String signature(String token, String handle, int pid, long time, String title, String text) {
        return signature(token, handle, null, pid, time, title, text);
    }

    static String signature(String token, String handle, String sessionId, int pid, long time, String title, String text) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(token.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            String identity = sessionId == null ? "2\n" + handle : "3\n" + handle + "\n" + sessionId;
            byte[] digest = mac.doFinal((identity + "\n" + pid + "\n" + time + "\n" + title + "\n" + text).getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte b : digest) hex.append(String.format("%02x", b & 0xff));
            return hex.toString();
        } catch (Exception error) { return null; }
    }

    private static boolean hexDigest(String value) {
        return value != null && value.matches("[a-f0-9]{64}");
    }

    private static boolean validSender(String handle, String sessionId, int pid) {
        return pid > 0 && SessionOpenRequest.validHandle(handle)
            && (sessionId == null || SessionOpenRequest.validSessionId(sessionId));
    }

    private static boolean validContent(String title, String text) {
        return title != null && text != null && title.length() <= MAX_TITLE && text.length() <= MAX_TEXT;
    }

    /** Only the extension holding this app's bridge token can raise a notification. */
    static boolean verify(String token, String signature, String handle, int pid, long time, String title, String text, long now) {
        return verify(token, signature, handle, null, pid, time, title, text, now);
    }

    static boolean verify(String token, String signature, String handle, String sessionId, int pid, long time, String title, String text, long now) {
        if (!validSender(handle, sessionId, pid)) return false;
        if (!hexDigest(token) || !hexDigest(signature)) return false;
        if (!validContent(title, text)) return false;
        if (Math.abs(now - time) > MAX_AGE_MS) return false;
        String expected = signature(token, handle, sessionId, pid, time, title, text);
        return expected != null && MessageDigest.isEqual(expected.getBytes(StandardCharsets.US_ASCII), signature.getBytes(StandardCharsets.US_ASCII));
    }
}
