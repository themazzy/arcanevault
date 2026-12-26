package com.arcanevault.app;

import android.graphics.Bitmap;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.util.concurrent.atomic.AtomicBoolean;

/** On-device OCR for a single rectified collector strip. No camera ownership. */
@CapacitorPlugin(name = "DeckloomCollector")
public final class DeckloomCollectorPlugin extends Plugin {
    private static final int WIDTH = 480;
    private static final int HEIGHT = 192;
    private final AtomicBoolean busy = new AtomicBoolean();
    private TextRecognizer reader;
    private boolean destroyed;

    @PluginMethod
    public synchronized void read(PluginCall call) {
        String encoded = call.getString("gray");
        if (destroyed || encoded == null || encoded.length() != WIDTH * HEIGHT * 4 / 3) {
            call.reject("Invalid collector strip");
            return;
        }
        // A slow cold start can outlive a web request. Don't queue stale frames.
        if (!busy.compareAndSet(false, true)) {
            call.reject("Reader busy", "BUSY");
            return;
        }
        try {
            byte[] gray = Base64.decode(encoded, Base64.NO_WRAP);
            if (gray.length != WIDTH * HEIGHT) throw new IllegalArgumentException();
            int[] pixels = new int[gray.length];
            for (int i = 0; i < pixels.length; i++) {
                pixels[i] = 0xff000000 | ((gray[i] & 255) * 0x010101);
            }
            Bitmap bitmap = Bitmap.createBitmap(pixels, WIDTH, HEIGHT, Bitmap.Config.ARGB_8888);
            if (reader == null) reader = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
            reader.process(InputImage.fromBitmap(bitmap, 0)).addOnCompleteListener(task -> {
                busy.set(false);
                if (!task.isSuccessful()) {
                    call.reject("Collector recognition failed");
                    return;
                }
                JSObject result = new JSObject();
                result.put("text", task.getResult().getText());
                call.resolve(result);
            });
        } catch (RuntimeException e) {
            busy.set(false);
            call.reject("Collector recognition unavailable");
        }
    }

    @Override
    protected synchronized void handleOnDestroy() {
        destroyed = true;
        if (reader != null) reader.close();
        reader = null;
    }
}
