package com.pivoice.app;

public final class RequestPolicyChecks {
    private static int checks;
    private static void check(boolean expected, String origin, String url, boolean mainFrame) {
        boolean actual = RequestPolicy.allows(origin, url, mainFrame);
        if (actual != expected) throw new AssertionError("Request boundary failed for " + url.substring(0, Math.min(url.length(), 90)) + ": expected " + expected + ", got " + actual);
        checks++;
    }
    private static void connection(String expected, String url) {
        String actual = RequestPolicy.connectionOrigin(java.net.URI.create(url));
        if (expected == null ? actual != null : !expected.equals(actual)) throw new AssertionError("Unexpected connection origin");
        checks++;
    }

    public static void main(String[] args) {
        String origin = "http://127.0.0.1:8765";
        String token = new String(new char[64]).replace('\0', 'a');
        connection(origin, origin + "/#" + token);
        connection("http://127.0.0.1:65535", "http://127.0.0.1:65535/#" + token);
        for (String invalid : new String[] {
            origin, origin + "/", origin + "/#bad", origin + "/#" + token.toUpperCase(),
            origin + "/other#" + token, origin + "/?a=b#" + token, "http://localhost:8765/#" + token,
            "http://u@127.0.0.1:8765/#" + token, "https://127.0.0.1:8765/#" + token,
            "http://127.0.0.1:0/#" + token, "http://127.0.0.1:65536/#" + token, "http://127.0.0.1:08765/#" + token
        }) connection(null, invalid);
        check(true, origin, origin + "/", true);
        check(true, origin, origin + "/app.js", false);
        check(true, origin, origin + "/api/state", false);
        check(false, origin, origin + "/api/state", true);
        check(true, origin, "data:image/jpeg;base64,YQ==", false);
        check(true, origin, "data:image/jpeg;base64,Az09+/==", false);
        check(false, origin, "data:image/jpeg;base64,Az09_===", false);
        check(false, origin, "data:image/jpeg;base64,YQ==", true);
        for (String denied : new String[] {
            "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml;base64,YQ==",
            "data:image/png;base64,YQ==", "data:image/jpeg;base64,", "data:image/jpeg;base64,<script>",
            "https://external.example/image.jpg", "http://127.0.0.1:8766/app.js",
            "http://127.0.0.1:8765@external.example/app.js", "http://external.example@127.0.0.1:8765/",
            "http://127.0.0.1:8765.evil.example/", "file:///private", "content://photos/1", "javascript:alert(1)", "not a URL"
        }) check(false, origin, denied, false);
        check(false, null, origin + "/", false);
        StringBuilder huge = new StringBuilder("data:image/jpeg;base64,");
        for (int i = 0; i <= 4 * 1024 * 1024; i++) huge.append('A');
        check(false, origin, huge.toString(), false);
        System.out.println("Native request policy passed " + checks + " executable Java checks.");
    }
}
