package com.aimeeting.recorder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Gemini API 호출 (REST generateContent) */
final class Gemini {
    private static final String BASE = "https://generativelanguage.googleapis.com/v1beta/models/";

    static final class GeminiException extends Exception {
        final int code; final long retryAfter;
        GeminiException(int code, String msg, long retryAfter) { super(msg); this.code = code; this.retryAfter = retryAfter; }
        boolean retryable() { return code == 429 || code >= 500 || code == -1 || code == 0; }
    }

    static String generate(String apiKey, String model, JSONObject body) throws GeminiException {
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL(BASE + model + ":generateContent").openConnection();
            con.setRequestMethod("POST");
            con.setDoOutput(true);
            con.setConnectTimeout(30000);
            con.setReadTimeout(300000);
            con.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            con.setRequestProperty("x-goog-api-key", apiKey);
            try (OutputStream os = con.getOutputStream()) { os.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            int code = con.getResponseCode();
            String text = read(code >= 400 ? con.getErrorStream() : con.getInputStream());
            if (code >= 400) throw error(code, text);

            JSONObject j = new JSONObject(text);
            JSONArray cands = j.optJSONArray("candidates");
            if (cands == null || cands.length() == 0) {
                String reason = j.optJSONObject("promptFeedback") != null ? j.getJSONObject("promptFeedback").optString("blockReason") : "빈 응답";
                throw new GeminiException(0, "AI가 응답하지 않았습니다 (" + reason + ")", 20);
            }
            JSONObject content = cands.getJSONObject(0).optJSONObject("content");
            JSONArray parts = content == null ? null : content.optJSONArray("parts");
            StringBuilder sb = new StringBuilder();
            if (parts != null) for (int i = 0; i < parts.length(); i++) {
                JSONObject p = parts.getJSONObject(i);
                if (!p.optBoolean("thought", false) && p.has("text")) sb.append(p.getString("text"));
            }
            if (sb.length() == 0) throw new GeminiException(0, "AI 응답이 비어 있습니다.", 20);
            return sb.toString();
        } catch (GeminiException e) {
            throw e;
        } catch (IOException e) {
            throw new GeminiException(-1, "인터넷 연결을 확인해 주세요.", 15);
        } catch (Exception e) {
            throw new GeminiException(0, "AI 응답 처리 오류: " + e.getMessage(), 20);
        } finally {
            if (con != null) con.disconnect();
        }
    }

    private static GeminiException error(int code, String text) {
        String msg = null; long retry = code == 429 ? 60 : code >= 500 ? 15 : 0;
        try {
            JSONObject err = new JSONObject(text).getJSONObject("error");
            msg = err.optString("message");
            JSONArray details = err.optJSONArray("details");
            if (details != null) for (int i = 0; i < details.length(); i++) {
                String d = details.getJSONObject(i).optString("retryDelay", "");
                if (!d.isEmpty()) retry = (long) Math.ceil(Double.parseDouble(d.replace("s", "")));
            }
        } catch (Exception ignored) {}
        String friendly;
        switch (code) {
            case 400: friendly = "요청 오류: " + msg; break;
            case 401: case 403: friendly = "API 키를 확인해 주세요."; break;
            case 404: friendly = "모델을 찾을 수 없습니다. 설정에서 다른 모델을 선택해 주세요."; break;
            case 429: friendly = "무료 사용 한도에 도달했습니다."; break;
            default: friendly = code >= 500 ? "Gemini 서버가 혼잡합니다." : ("오류 " + code + ": " + msg);
        }
        return new GeminiException(code, friendly, retry);
    }

    private static String read(InputStream is) throws IOException {
        if (is == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192]; int n;
        while ((n = is.read(buf)) > 0) out.write(buf, 0, n);
        is.close();
        return out.toString("UTF-8");
    }
}
