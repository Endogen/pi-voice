package com.pivoice.app;

import java.net.URI;

/** Pure-Java request boundary, exercised on a JVM as well as used by WebView. */
final class RequestPolicy {
    private static final String JPEG = "data:image/jpeg;base64,";
    private RequestPolicy() {}

    static boolean allows(String origin, String url, boolean mainFrame) {
        if (origin == null || url == null) return false;
        // WebView also intercepts data URLs. These are the in-memory JPEGs made
        // by our picker, not network requests. Never permit them as documents,
        // or allow arbitrary HTML/SVG/file URLs through this exception.
        if (!mainFrame && url.startsWith(JPEG)) return validPreview(url);
        return sameOrigin(origin, url, mainFrame);
    }

    private static boolean validPreview(String url) {
        int length = url.length() - JPEG.length();
        if (length == 0 || length > 4 * 1024 * 1024) return false;
        for (int i = JPEG.length(); i < url.length(); i++) {
            if (!base64Character(url.charAt(i))) return false;
        }
        return true;
    }

    private static boolean base64Character(char c) {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
            || "+/=".indexOf(c) >= 0;
    }

    // Only the canonical URL returned by the Termux host may establish trust.
    static String connectionOrigin(URI uri) {
        int port = uri.getPort();
        String token = uri.getRawFragment();
        if (port < 1 || port > 65535 || token == null || !token.matches("[a-f0-9]{64}")) return null;
        String origin = "http://127.0.0.1:" + port;
        return uri.toString().equals(origin + "/#" + token) ? origin : null;
    }

    private static boolean sameOrigin(String origin, String url, boolean mainFrame) {
        try {
            URI request = new URI(url);
            return "http".equals(request.getScheme()) && origin.equals("http://" + request.getRawAuthority())
                && (!mainFrame || "/".equals(request.getPath()));
        } catch (Exception invalid) { return false; }
    }
}
