package com.arcanevault.app;

import android.Manifest;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Size;
import android.view.ViewGroup;
import androidx.camera.core.Camera;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.CameraState;
import androidx.camera.core.ImageAnalysis;
import androidx.camera.core.Preview;
import androidx.camera.core.UseCaseGroup;
import androidx.camera.core.ViewPort;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.view.PreviewView;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "DeckloomCamera", permissions = {
    @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
})
public final class DeckloomCameraPlugin extends Plugin {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private ProcessCameraProvider provider;
    private PreviewView view;
    private Preview preview;
    private ImageAnalysis analysis;
    private Camera camera;
    private PluginCall starting;
    private volatile CardAnalyzer frames;

    // Early collector read: card() with read=true starts ML Kit on that
    // frame's strip at once, while the crop is still crossing to the
    // WebView, and collector() collects the answer. Only the latest frame's
    // read is kept, and a new one does not start while one is running.
    private static final class Read {
        final int id;
        final long start = SystemClock.elapsedRealtime();
        final List<PluginCall> waiters = new ArrayList<>();
        boolean done;
        String text;
        long ms;
        Read(int id) { this.id = id; }
    }
    private final Object reads = new Object();
    private Read read;
    private TextRecognizer recognizer;
    private boolean readerClosed;

    @PluginMethod public void capabilities(PluginCall call) {
        JSObject result = new JSObject();
        result.put("version", 1);
        // hold + card(corners): the JS edge finder can retry a frame with no card.
        result.put("hold", true);
        // card(read) + collector(): the collector number is read in Android.
        result.put("read", true);
        call.resolve(result);
    }

    @PluginMethod public void start(PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "permissionResult");
        } else permissionResult(call);
    }

    @PermissionCallback private void permissionResult(PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            call.reject("Camera permission required");
            return;
        }
        ui.post(() -> {
            if (view != null || starting != null) {
                call.reject("CameraX already started");
                return;
            }
            starting = call;
            ui.postDelayed(() -> {
                if (starting == call) fail("CameraX startup timed out");
            }, 7000);
            try {
                var ready = ProcessCameraProvider.getInstance(getContext());
                ready.addListener(() -> {
                    if (starting != call) return;
                    try {
                        provider = ready.get();
                        var web = getBridge().getWebView();
                        ViewGroup parent = (ViewGroup)web.getParent();
                        web.setBackgroundColor(Color.TRANSPARENT);
                        view = new PreviewView(getActivity());
                        view.setImplementationMode(PreviewView.ImplementationMode.COMPATIBLE);
                        view.setScaleType(PreviewView.ScaleType.FILL_CENTER);
                        view.addOnLayoutChangeListener((v, l, t, r, b, oldL, oldT, oldR, oldB) -> {
                            if (v != view || r <= l || b <= t ||
                                (r-l == oldR-oldL && b-t == oldB-oldT)) return;
                            v.post(() -> {
                                if (view == v) bindCamera();
                            });
                        });
                        parent.addView(view, 0, new ViewGroup.LayoutParams(-1, -1));
                    } catch (Exception e) {
                        fail("CameraX unavailable: " + e.getClass().getSimpleName());
                    }
                }, ContextCompat.getMainExecutor(getContext()));
            } catch (RuntimeException e) {
                fail("CameraX initialization failed");
            }
        });
    }

    private void bindCamera() {
        try {
            ViewPort viewport = view.getViewPort();
            if (viewport == null) return;
            unbind();
            int rotation = view.getDisplay().getRotation();
            preview = new Preview.Builder().setTargetRotation(rotation).build();
            preview.setSurfaceProvider(view.getSurfaceProvider());
            analysis = new ImageAnalysis.Builder()
                .setTargetRotation(rotation)
                .setTargetResolution(new Size(view.getWidth() > view.getHeight() ? 1920 : 1080,
                                              view.getWidth() > view.getHeight() ? 1080 : 1920))
                .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build();
            frames = new CardAnalyzer();
            analysis.setAnalyzer(worker, frames);
            UseCaseGroup group = new UseCaseGroup.Builder().setViewPort(viewport)
                .addUseCase(preview).addUseCase(analysis).build();
            camera = provider.bindToLifecycle(getActivity(), CameraSelector.DEFAULT_BACK_CAMERA, group);
            if (starting != null) {
                JSObject result = new JSObject();
                result.put("torch", camera.getCameraInfo().hasFlashUnit());
                starting.resolve(result);
                starting = null;
            }
        } catch (RuntimeException e) {
            fail("CameraX binding failed: " + e.getClass().getSimpleName());
        }
    }

    @PluginMethod public void probe(PluginCall call) {
        CardAnalyzer current = frames;
        if (current == null) { call.reject("CameraX inactive"); return; }
        try { call.resolve(current.probe()); }
        catch (RuntimeException e) { call.reject("Analysis unavailable"); }
    }

    @PluginMethod public void card(PluginCall call) {
        CardAnalyzer current = frames;
        int id = call.getInt("id", -1);
        if (current == null || worker.isShutdown()) { call.reject("CameraX inactive"); return; }
        float[] corners = cornersOf(call);
        worker.execute(() -> {
            try {
                JSObject result = corners != null ? current.heldCard(id, corners) : current.card(id);
                if (result == null || current != frames) call.reject("Frame expired", "STALE");
                else {
                    byte[] gray = current.stripGray(id);
                    boolean reading = call.getBoolean("read", false) && startRead(id, gray);
                    result.put("reading", reading);
                    // Older clients and local OCR still need the pixels immediately.
                    if (reading && call.getBoolean("deferStrip", false)) result.put("stripDeferred", true);
                    else if (gray != null) result.put("strip", Base64.encodeToString(gray, Base64.NO_WRAP));
                    call.resolve(result);
                }
            } catch (RuntimeException e) { call.reject("CameraX crop failed"); }
        });
    }

    @PluginMethod public void strip(PluginCall call) {
        CardAnalyzer current = frames;
        int id = call.getInt("id", -1);
        byte[] gray = current == null ? null : current.stripGray(id);
        if (gray == null || current != frames) { call.reject("Frame expired", "STALE"); return; }
        JSObject result = new JSObject();
        result.put("id", id);
        result.put("strip", Base64.encodeToString(gray, Base64.NO_WRAP));
        call.resolve(result);
    }

    // The next analysed frame, kept at full resolution if no card was found
    // in it, so the JS edge finder can try (CameraX's fallback).
    @PluginMethod public void hold(PluginCall call) {
        CardAnalyzer current = frames;
        if (current == null) { call.reject("CameraX inactive"); return; }
        current.hold(call);
    }

    // Optional corners for card(): four x,y pairs in the held frame's small copy.
    private static float[] cornersOf(PluginCall call) {
        JSArray list = call.getArray("corners");
        if (list == null || list.length() != 8) return null;
        try {
            float[] out = new float[8];
            for (int i = 0; i < 8; i++) out[i] = (float) list.getDouble(i);
            return out;
        } catch (org.json.JSONException e) {
            return null;
        }
    }

    private boolean startRead(int id, byte[] gray) {
        byte[] text = CollectorText.normalize(gray);
        if (text == null) return false;
        final Read next = new Read(id);
        synchronized (reads) {
            if (readerClosed || (read != null && !read.done)) return false;
            read = next;
        }
        try {
            int[] pixels = new int[text.length];
            for (int i = 0; i < pixels.length; i++) pixels[i] = 0xff000000 | ((text[i] & 255) * 0x010101);
            Bitmap bitmap = Bitmap.createBitmap(pixels, CollectorText.WIDTH, CollectorText.HEIGHT, Bitmap.Config.ARGB_8888);
            TextRecognizer reader;
            synchronized (reads) {
                if (recognizer == null) recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
                reader = recognizer;
            }
            reader.process(InputImage.fromBitmap(bitmap, 0)).addOnCompleteListener(task ->
                finishRead(next, task.isSuccessful() ? task.getResult().getText() : null));
            return true;
        } catch (RuntimeException e) {
            finishRead(next, null);
            return false;
        }
    }

    private void finishRead(Read done, String text) {
        List<PluginCall> waiting;
        synchronized (reads) {
            done.done = true;
            done.text = text;
            done.ms = SystemClock.elapsedRealtime() - done.start;
            waiting = new ArrayList<>(done.waiters);
            done.waiters.clear();
        }
        for (PluginCall call : waiting) answerRead(call, done);
    }

    private static void answerRead(PluginCall call, Read done) {
        if (done.text == null) { call.reject("Collector recognition failed"); return; }
        JSObject result = new JSObject();
        result.put("text", done.text);
        result.put("ms", done.ms);
        call.resolve(result);
    }

    // The answer of the early read for frame id, waiting for it if needed.
    @PluginMethod public void collector(PluginCall call) {
        int id = call.getInt("id", -1);
        Read current;
        synchronized (reads) {
            current = read;
            if (current == null || current.id != id) { call.reject("No read for this frame", "STALE"); return; }
            if (!current.done) { current.waiters.add(call); return; }
        }
        answerRead(call, current);
    }

    private void closeReader() {
        List<PluginCall> waiting = new ArrayList<>();
        synchronized (reads) {
            readerClosed = true;
            if (read != null) { waiting.addAll(read.waiters); read.waiters.clear(); }
            if (recognizer != null) recognizer.close();
            recognizer = null;
        }
        for (PluginCall call : waiting) call.reject("CameraX destroyed");
    }

    @PluginMethod public void torch(PluginCall call) {
        ui.post(() -> {
            if (camera != null) camera.getCameraControl().enableTorch(call.getBoolean("on", false));
            call.resolve();
        });
    }

    private void unbind() {
        CardAnalyzer current = frames;
        frames = null;
        if (current != null) current.close();
        if (analysis != null) analysis.clearAnalyzer();
        if (camera != null) provider.unbind(preview, analysis);
        camera = null;
        preview = null;
        analysis = null;
    }

    private void fail(String reason) {
        if (starting != null) starting.reject(reason);
        starting = null;
        unbind();
        if (view != null && view.getParent() instanceof ViewGroup parent) parent.removeView(view);
        view = null;
    }

    // CameraX closes the sensor asynchronously. Wait for the lens before
    // allowing the legacy preview fragment to call Camera.open().
    @PluginMethod public void stop(PluginCall call) {
        ui.post(() -> {
            Camera closing = camera;
            fail("CameraX stopped");
            if (closing == null) call.resolve();
            else awaitClose(closing, call, 40);
        });
    }

    private void awaitClose(Camera closing, PluginCall call, int tries) {
        CameraState state = closing.getCameraInfo().getCameraState().getValue();
        if (state != null && state.getType() == CameraState.Type.CLOSED) call.resolve();
        else if (tries > 0) ui.postDelayed(() -> awaitClose(closing, call, tries - 1), 40);
        else call.resolve();
    }

    @Override protected void handleOnDestroy() {
        getActivity().runOnUiThread(() -> {
            fail("CameraX destroyed");
            worker.shutdown();
            closeReader();
        });
    }
}
