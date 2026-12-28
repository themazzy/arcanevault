package com.arcanevault.app;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Rect;
import android.os.SystemClock;
import android.util.Base64;
import androidx.camera.core.ImageAnalysis;
import androidx.camera.core.ImageProxy;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.concurrent.atomic.AtomicInteger;

/** A single CameraX analysis thread owns the source pixels. The bridge
 * polls metadata only, then explicitly requests one identified card crop. */
final class CardAnalyzer implements ImageAnalysis.Analyzer {
    // A viewport change replaces the analyzer. Never reuse an outstanding
    // bridge ID for a different frame after a rotation or camera restart.
    private static final AtomicInteger SEQUENCE = new AtomicInteger();
    private static final int WIDTH = 640, HEIGHT = 896;
    private static final float[] TARGET = {0,0, WIDTH,0, WIDTH,HEIGHT, 0,HEIGHT};
    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
    private final Bitmap[] cards = new Bitmap[4];
    // The collector line, cut from the full analysis frame rather than from
    // the 640x896 crop after JPEG, so its small text is resampled only once.
    // Same card fractions and size as collectorStrip.js and the reader bridge.
    static final int STRIP_W = 480, STRIP_H = 192;
    private static final float[] STRIP_AREA = {.012f,.903f, .344f,.903f, .344f,.998f, .012f,.998f};
    private static final float[] STRIP_TARGET = {0,0, STRIP_W,0, STRIP_W,STRIP_H, 0,STRIP_H};
    private final Bitmap[] strips = new Bitmap[cards.length];
    private final Matrix inverse = new Matrix(), stripWarp = new Matrix();
    private final float[] stripSource = new float[8];
    private final int[] stripPixels = new int[STRIP_W * STRIP_H];
    private final int[] ids = new int[cards.length];
    private final long[] times = new long[cards.length];
    private Bitmap source;
    private ByteBuffer padded;
    private CardEdges detector;
    private int w, h, rotation = -1, samples, slot;
    private long epoch, lastTime;
    private int fps;
    private volatile long activeUntil = SystemClock.elapsedRealtime() + 2000;
    private volatile boolean stopped;
    private JSObject latest;
    private long published;
    private volatile boolean failed;
    // A frame CardEdges saw no card in, kept on request so the JS edge
    // finder can look at a small copy and then ask for the full-resolution
    // crop at the corners it found (CameraX's fallback on dark mats).
    static final int HELD_SHORT = 360;
    private PluginCall holdCall;
    private Bitmap held, heldSmall, heldCard, heldStrip;
    private final Rect heldRect = new Rect();
    private int heldId, heldDegrees, heldRw, heldRh;
    private long heldTime;

    synchronized void close() {
        stopped = true;
        latest = null;
        java.util.Arrays.fill(cards, null);
        java.util.Arrays.fill(strips, null);
        held = heldSmall = heldCard = heldStrip = null;
        if (holdCall != null) holdCall.reject("CameraX stopped", "STALE");
        holdCall = null;
    }

    /** Answers with the next analysed frame: a small upright JPEG of it when
     * CardEdges found no card, or {found: true} when it did. */
    synchronized void hold(PluginCall call) {
        if (stopped) { call.reject("CameraX stopped", "STALE"); return; }
        if (holdCall != null) holdCall.reject("Superseded", "STALE");
        holdCall = call;
        activeUntil = SystemClock.elapsedRealtime() + 800;
    }

    /** The full-resolution crop of the held frame at corners given in its
     * small copy's pixels, in the same form as card(). */
    synchronized JSObject heldCard(int id, float[] corners) {
        if (held == null || id != heldId || SystemClock.elapsedRealtime() - heldTime > 1500) return null;
        float scale = heldRw / (float) HELD_SHORT;
        float[] src = new float[8];
        for (int i = 0; i < 8; i += 2) {
            toSource(corners[i] * scale, corners[i+1] * scale, heldRect, heldDegrees, heldRw, heldRh, src, i);
        }
        Matrix warp = new Matrix();
        if (!warp.setPolyToPoly(src, 0, TARGET, 0, 4)) return null;
        if (heldCard == null) heldCard = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888);
        heldCard.eraseColor(Color.BLACK);
        new Canvas(heldCard).drawBitmap(held, warp, paint);
        heldStrip = drawStrip(held, warp, heldStrip);
        return encode(id, heldCard, heldStrip, heldTime);
    }

    private void answerHold(PluginCall call, boolean found, ImageProxy image, ByteBuffer bytes, int row,
                            Rect rect, int degrees, int rw, int rh, int id, long start) {
        JSObject result = new JSObject();
        result.put("id", id);
        if (found) {
            result.put("found", true);
            call.resolve(result);
            return;
        }
        long copyStart = SystemClock.elapsedRealtime();
        Bitmap frame = copyFrame(image, bytes, row, held);
        int sw = HELD_SHORT, sh = Math.round(rh * (float) HELD_SHORT / rw);
        float[] src = new float[8];
        toSource(0, 0, rect, degrees, rw, rh, src, 0);
        toSource(rw, 0, rect, degrees, rw, rh, src, 2);
        toSource(rw, rh, rect, degrees, rw, rh, src, 4);
        toSource(0, rh, rect, degrees, rw, rh, src, 6);
        Matrix upright = new Matrix();
        if (!upright.setPolyToPoly(src, 0, new float[]{0,0, sw,0, sw,sh, 0,sh}, 0, 4)) {
            call.reject("Frame transform failed");
            return;
        }
        synchronized (this) {
            if (stopped) { call.reject("CameraX stopped", "STALE"); return; }
            held = frame;
            if (heldSmall == null || heldSmall.getWidth() != sw || heldSmall.getHeight() != sh) {
                heldSmall = Bitmap.createBitmap(sw, sh, Bitmap.Config.ARGB_8888);
            }
            heldSmall.eraseColor(Color.BLACK);
            new Canvas(heldSmall).drawBitmap(held, upright, paint);
            heldId = id;
            heldTime = start;
            heldRect.set(rect);
            heldDegrees = degrees;
            heldRw = rw;
            heldRh = rh;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (!heldSmall.compress(Bitmap.CompressFormat.JPEG, 92, out)) { call.reject("Encode failed"); return; }
            result.put("value", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
        }
        result.put("width", sw);
        result.put("height", sh);
        result.put("copy", SystemClock.elapsedRealtime() - copyStart);
        call.resolve(result);
    }

    // Upright analysis coordinates to the sensor buffer's own pixels.
    private static void toSource(float x, float y, Rect rect, int degrees, int rw, int rh, float[] out, int i) {
        out[i] = rect.left + (degrees == 90 ? y : degrees == 180 ? rw-x : degrees == 270 ? rh-y : x);
        out[i+1] = rect.top + (degrees == 90 ? rw-x : degrees == 180 ? rh-y : degrees == 270 ? x : y);
    }

    synchronized JSObject probe() {
        long now = SystemClock.elapsedRealtime();
        activeUntil = now + 800;
        if (failed) throw new IllegalStateException("Frame analysis failed");
        return latest != null && now - published <= 220 ? latest : new JSObject();
    }

    // The collector strip the last card() or heldCard() sent, for the
    // plugin's early ML Kit read of that same frame.
    private byte[] lastGray;
    private int lastGrayId = -1;

    synchronized byte[] stripGray(int id) {
        return id == lastGrayId ? lastGray : null;
    }

    synchronized JSObject card(int id) {
        for (int i = 0; i < cards.length; i++) {
            if (cards[i] == null || id != ids[i] || SystemClock.elapsedRealtime() - times[i] > 420) continue;
            return encode(id, cards[i], strips[i], times[i]);
        }
        return null;
    }

    private JSObject encode(int id, Bitmap crop, Bitmap strip, long time) {
        long encodeStart = SystemClock.elapsedRealtime();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        if (!crop.compress(Bitmap.CompressFormat.JPEG, 95, out)) return null;
        JSObject result = new JSObject();
        result.put("id", id);
        result.put("value", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
        byte[] gray = strip != null ? stripGray(strip) : null;
        if (gray != null) result.put("strip", Base64.encodeToString(gray, Base64.NO_WRAP));
        lastGray = gray;
        lastGrayId = id;
        result.put("encode", SystemClock.elapsedRealtime() - encodeStart);
        result.put("age", SystemClock.elapsedRealtime() - time);
        return result;
    }

    // CardEdges' luminance, (3R+6G+B)/10, of one RGBA source pixel.
    private static int luma(ByteBuffer bytes, int p) {
        return (3*(bytes.get(p)&255) + 6*(bytes.get(p+1)&255) + (bytes.get(p+2)&255)) / 10;
    }

    // Same luma weights as visionCore.rgbaToGrayU8.
    private byte[] stripGray(Bitmap strip) {
        strip.getPixels(stripPixels, 0, STRIP_W, 0, 0, STRIP_W, STRIP_H);
        byte[] gray = new byte[stripPixels.length];
        for (int i = 0; i < gray.length; i++) {
            int c = stripPixels[i];
            gray[i] = (byte)((((c >> 16) & 255) * 299 + ((c >> 8) & 255) * 587 + (c & 255) * 114 + 500) / 1000);
        }
        return gray;
    }

    // Map the strip's card fractions back through the card warp into source
    // pixels, then rectify that area alone at the reader's size.
    private Bitmap drawStrip(Bitmap from, Matrix warp, Bitmap into) {
        if (!warp.invert(inverse)) return null;
        for (int i = 0; i < 8; i += 2) {
            stripSource[i] = STRIP_AREA[i] * WIDTH;
            stripSource[i + 1] = STRIP_AREA[i + 1] * HEIGHT;
        }
        inverse.mapPoints(stripSource);
        if (!stripWarp.setPolyToPoly(stripSource, 0, STRIP_TARGET, 0, 4)) return null;
        if (into == null) into = Bitmap.createBitmap(STRIP_W, STRIP_H, Bitmap.Config.ARGB_8888);
        into.eraseColor(Color.WHITE);
        new Canvas(into).drawBitmap(from, stripWarp, paint);
        return into;
    }

    // Copy the RGBA plane into a bitmap of the buffer's padded width.
    // The last row may not expose its padding in ImageProxy's buffer limit.
    private Bitmap copyFrame(ImageProxy image, ByteBuffer bytes, int row, Bitmap into) {
        int paddedWidth = row / 4;
        int rows = image.getHeight();
        if (into == null || into.getWidth() != paddedWidth || into.getHeight() != rows) {
            into = Bitmap.createBitmap(paddedWidth, rows, Bitmap.Config.ARGB_8888);
        }
        bytes.rewind();
        if (bytes.remaining() < row * rows) {
            if (padded == null || padded.capacity() != row * rows) padded = ByteBuffer.allocate(row * rows);
            padded.clear();
            padded.put(bytes).rewind();
            bytes = padded;
        }
        into.copyPixelsFromBuffer(bytes);
        return into;
    }

    @Override public void analyze(ImageProxy image) {
        try {
            long now = SystemClock.elapsedRealtime();
            if (stopped || now > activeUntil || now - lastTime < 45) return;
            if (now - lastTime > 500) {
                detector = null;
                epoch = now;
                samples = fps = 0;
            }
            lastTime = now;
            process(image, now);
        } catch (RuntimeException error) {
            failed = true;
        } finally {
            image.close();
        }
    }

    private void process(ImageProxy image, long start) {
        Rect rect = image.getCropRect();
        int degrees = image.getImageInfo().getRotationDegrees();
        boolean sideways = degrees == 90 || degrees == 270;
        int rw = sideways ? rect.height() : rect.width();
        int rh = sideways ? rect.width() : rect.height();
        float scale = 256f / Math.min(rw, rh);
        if (detector == null || rotation != degrees || w != Math.round(rw*scale) || h != Math.round(rh*scale)) {
            w = Math.round(rw * scale);
            h = Math.round(rh * scale);
            rotation = degrees;
            detector = new CardEdges(w, h);
        }
        ImageProxy.PlaneProxy plane = image.getPlanes()[0];
        ByteBuffer bytes = plane.getBuffer().duplicate();
        int row = plane.getRowStride(), pixel = plane.getPixelStride();
        if (pixel != 4) throw new IllegalStateException("Expected RGBA");
        int[] gray = detector.luminance();
        int origin = rect.top * row + rect.left * pixel;
        int dx = pixel, dy = row;
        if (degrees == 90 || degrees == 180) origin += (rect.height() - 1) * row;
        if (degrees == 180 || degrees == 270) origin += (rect.width() - 1) * pixel;
        if (degrees == 90) { dx = -row; dy = pixel; }
        if (degrees == 180) { dx = -pixel; dy = -row; }
        if (degrees == 270) { dx = row; dy = -pixel; }
        // Average a 2x2 grid of source pixels per output pixel instead of
        // taking one: on a dim, dark table the single pixel's sensor noise
        // was as large as the step at the card's black border. The edge
        // model was trained on this exact sampling.
        int hx = Math.max(1, rw / w / 2), hy = Math.max(1, rh / h / 2);
        for (int y = 0; y < h; y++) {
            int sy = y * rh / h;
            int base = origin + sy * dy, below = origin + Math.min(rh - 1, sy + hy) * dy;
            for (int x = 0; x < w; x++) {
                int sx = x * rw / w;
                int a = sx * dx, b = Math.min(rw - 1, sx + hx) * dx;
                gray[y*w+x] = (luma(bytes, base + a) + luma(bytes, base + b)
                    + luma(bytes, below + a) + luma(bytes, below + b)) / 4;
            }
        }
        CardEdges.Result hit = detector.detect();
        int id = SEQUENCE.incrementAndGet();
        JSObject meta = new JSObject();
        meta.put("id", id);
        meta.put("width", w);
        meta.put("height", h);
        meta.put("sensor", rw + "x" + rh);
        meta.put("detect", SystemClock.elapsedRealtime() - start);
        if (hit != null) {
            float[] src = new float[8];
            JSArray corners = new JSArray(), thumb = new JSArray();
            for (int i = 0; i < 8; i += 2) {
                toSource(hit.corners[i] * rw / w, hit.corners[i+1] * rh / h, rect, degrees, rw, rh, src, i);
                JSObject point = new JSObject();
                point.put("x", (double)hit.corners[i]);
                point.put("y", (double)hit.corners[i+1]);
                corners.put(point);
            }
            for (int k : hit.thumb) thumb.put(k);
            Matrix warp = new Matrix();
            if (!warp.setPolyToPoly(src, 0, TARGET, 0, 4)) return;
            // Keep stride padding out of the warp.
            long copyStart = SystemClock.elapsedRealtime();
            source = copyFrame(image, bytes, row, source);
            long copied = SystemClock.elapsedRealtime();
            synchronized (this) {
                if (stopped) return;
                int index = slot++ % cards.length;
                if (cards[index] == null) cards[index] = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888);
                new Canvas(cards[index]).drawBitmap(source, warp, paint);
                strips[index] = drawStrip(source, warp, strips[index]);
                ids[index] = id;
                times[index] = start;
            }
            // Per-frame cost of keeping a crop ready, for the admin log.
            meta.put("copy", copied - copyStart);
            meta.put("warp", SystemClock.elapsedRealtime() - copied);
            meta.put("corners", corners);
            meta.put("thumb", thumb);
            meta.put("quality", hit.quality);
            meta.put("clipped", hit.clipped);
            meta.put("support", hit.support);
            meta.put("layered", hit.layered);
        }
        PluginCall wanted;
        synchronized (this) {
            wanted = holdCall;
            holdCall = null;
        }
        if (wanted != null) answerHold(wanted, hit != null, image, bytes, row, rect, degrees, rw, rh, id, start);
        samples++;
        if (start - epoch >= 1000) {
            fps = Math.round(samples * 1000f / (start - epoch));
            epoch = start;
            samples = 0;
        }
        meta.put("fps", fps);
        meta.put("total", SystemClock.elapsedRealtime() - start);
        synchronized (this) {
            if (stopped) return;
            latest = meta;
            published = start;
        }
    }
}
