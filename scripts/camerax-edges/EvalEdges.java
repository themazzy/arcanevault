package com.arcanevault.app;
import java.nio.file.*;
import java.util.*;
// Scores CardEdges on the photos render-test.mjs wrote. Reads
// "file w h x0 y0 x1 y1 x2 y2 x3 y3 group" lines and prints, per group,
// how often a card was found and how often its corners were accurate
// (mean corner error <= 3.5 px at 256, about 15 px on a 1080 frame).
// Build with the app's CardEdges.java and EdgeModel.java beside it.
public class EvalEdges {
  public static void main(String[] a) throws Exception {
    Map<String, int[]> g = new TreeMap<>();
    List<String> lines = Files.readAllLines(Path.of(a[0]));
    long t0 = System.nanoTime();
    for (String line : lines) {
      String[] p = line.split(" ");
      byte[] gray = Files.readAllBytes(Path.of(p[0]));
      int w = Integer.parseInt(p[1]), h = Integer.parseInt(p[2]);
      CardEdges d = new CardEdges(w, h);
      int[] px = d.luminance();
      for (int j = 0; j < gray.length; j++) px[j] = gray[j] & 255;
      CardEdges.Result r = d.detect();
      double err = 1e9;
      if (r != null) { err = 0; for (int k = 0; k < 4; k++) err += Math.hypot(r.corners[2*k] - Double.parseDouble(p[3+2*k]), r.corners[2*k+1] - Double.parseDouble(p[4+2*k])); err /= 4; }
      if (Boolean.getBoolean("dump") && r != null) { StringBuilder sb = new StringBuilder(p[0]); for (int k = 0; k < 4; k++) sb.append(String.format(Locale.ROOT, " %.0f,%.0f(%+.0f,%+.0f)", r.corners[2*k], r.corners[2*k+1], r.corners[2*k]-Double.parseDouble(p[3+2*k]), r.corners[2*k+1]-Double.parseDouble(p[4+2*k]))); System.out.println(sb); }
      for (String key : new String[]{p[11], "ALL"}) {
        int[] c = g.computeIfAbsent(key, k -> new int[3]);
        c[0]++; if (r != null) c[1]++; if (err <= 3.5) c[2]++;
      }
    }
    for (var e : g.entrySet()) System.out.printf(Locale.ROOT, "%-20s n=%4d found %5.1f%% accurate %5.1f%%%n", e.getKey(), e.getValue()[0], 100.0*e.getValue()[1]/e.getValue()[0], 100.0*e.getValue()[2]/e.getValue()[0]);
    System.out.printf(Locale.ROOT, "%.2f ms/frame%n", (System.nanoTime()-t0)/1e6/lines.size());
  }
}
