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

    synchronized void close() {
        stopped = true;
        latest = null;
        java.util.Arrays.fill(cards, null);
        java.util.Arrays.fill(strips, null);
    }

    synchronized JSObject probe() {
        long now = SystemClock.elapsedRealtime();
        activeUntil = now + 800;
        if (failed) throw new IllegalStateException("Frame analysis failed");
        return latest != null && now - published <= 220 ? latest : new JSObject();
    }

    synchronized JSObject card(int id) {
        for (int i = 0; i < cards.length; i++) {
            if (cards[i] == null || id != ids[i] || SystemClock.elapsedRealtime() - times[i] > 420) continue;
            long encodeStart = SystemClock.elapsedRealtime();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (!cards[i].compress(Bitmap.CompressFormat.JPEG, 95, out)) break;
            JSObject result = new JSObject();
            result.put("id", id);
            result.put("value", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
            if (strips[i] != null) result.put("strip", Base64.encodeToString(stripGray(strips[i]), Base64.NO_WRAP));
            result.put("encode", SystemClock.elapsedRealtime() - encodeStart);
            result.put("age", SystemClock.elapsedRealtime() - times[i]);
            return result;
        }
        return null;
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
    private void drawStrip(int index, Matrix warp) {
        if (!warp.invert(inverse)) { strips[index] = null; return; }
        for (int i = 0; i < 8; i += 2) {
            stripSource[i] = STRIP_AREA[i] * WIDTH;
            stripSource[i + 1] = STRIP_AREA[i + 1] * HEIGHT;
        }
        inverse.mapPoints(stripSource);
        if (!stripWarp.setPolyToPoly(stripSource, 0, STRIP_TARGET, 0, 4)) { strips[index] = null; return; }
        if (strips[index] == null) strips[index] = Bitmap.createBitmap(STRIP_W, STRIP_H, Bitmap.Config.ARGB_8888);
        strips[index].eraseColor(Color.WHITE);
        new Canvas(strips[index]).drawBitmap(source, stripWarp, paint);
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
        for (int y = 0; y < h; y++) {
            int base = origin + (y * rh / h) * dy;
            for (int x = 0; x < w; x++) {
                int p = base + (x * rw / w) * dx;
                gray[y*w+x] = (3*(bytes.get(p)&255) + 6*(bytes.get(p+1)&255) + (bytes.get(p+2)&255)) / 10;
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
                float x = hit.corners[i] * rw / w, y = hit.corners[i+1] * rh / h;
                src[i] = rect.left + (degrees == 90 ? y : degrees == 180 ? rw-x : degrees == 270 ? rh-y : x);
                src[i+1] = rect.top + (degrees == 90 ? rw-x : degrees == 180 ? rh-y : degrees == 270 ? x : y);
                JSObject point = new JSObject();
                point.put("x", (double)hit.corners[i]);
                point.put("y", (double)hit.corners[i+1]);
                corners.put(point);
            }
            for (int k : hit.thumb) thumb.put(k);
            Matrix warp = new Matrix();
            if (!warp.setPolyToPoly(src, 0, TARGET, 0, 4)) return;
            // Keep stride padding out of the warp. The last row may not
            // expose its padding in ImageProxy's buffer limit.
            int paddedWidth = row / 4;
            int rows = image.getHeight();
            if (source == null || source.getWidth() != paddedWidth || source.getHeight() != rows) {
                source = Bitmap.createBitmap(paddedWidth, rows, Bitmap.Config.ARGB_8888);
            }
            long copyStart = SystemClock.elapsedRealtime();
            bytes.rewind();
            if (bytes.remaining() < row * rows) {
                if (padded == null || padded.capacity() != row * rows) padded = ByteBuffer.allocate(row * rows);
                padded.clear();
                padded.put(bytes).rewind();
                bytes = padded;
            }
            source.copyPixelsFromBuffer(bytes);
            long copied = SystemClock.elapsedRealtime();
            synchronized (this) {
                if (stopped) return;
                int index = slot++ % cards.length;
                if (cards[index] == null) cards[index] = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888);
                new Canvas(cards[index]).drawBitmap(source, warp, paint);
                drawStrip(index, warp);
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
