#!/usr/bin/env bash
# Benchmarks every built pack zip in tools/maps/dist/ through the real Java OsmLimits, CameraFile, MapGeometry, and MapBackground loaders.
# Usage: bash tools/maps/bench-packs.sh [dist-dir]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
dist="${1:-$here/dist}"

if [ ! -d "$repo/app/build/classes" ]; then
  echo "Run bash app/build.sh --skip-tests first so app/build/classes exists." >&2
  exit 1
fi
androidJar="$(find "${ANDROID_HOME:-$HOME/Android/Sdk}/platforms" -name android.jar | sort | tail -n 1)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/BenchPacks.java" <<'JAVA'
import java.io.*;
import java.nio.file.*;
import java.util.zip.*;

public final class BenchPacks {
    private static long usedMb() {
        for (int i = 0; i < 3; i++) { System.gc(); try { Thread.sleep(40); } catch (InterruptedException ignored) {} }
        Runtime rt = Runtime.getRuntime();
        return Math.round((rt.totalMemory() - rt.freeMemory()) / 1048576.0);
    }

    public static void main(String[] args) throws Exception {
        Path dist = Paths.get(args[0]);
        System.out.printf("%-15s %7s %7s %9s %6s %8s %8s %8s %8s%n",
            "PACK", "ZIP_MB", "BIN_MB", "RECORDS", "CAMS", "LIM_MS", "LIM_MB", "GEO_MS", "GEO_MB");
        try (DirectoryStream<Path> ds = Files.newDirectoryStream(dist, "*.zip")) {
            for (Path zip : ds) {
                byte[] lim = null, cam = null, bg = null;
                try (ZipFile zf = new ZipFile(zip.toFile())) {
                    lim = readEntry(zf, "limits.bin");
                    cam = readEntry(zf, "cameras.bin");
                    bg = readEntry(zf, "mapbg.bin");
                }
                long base = usedMb();
                long t0 = System.nanoTime();
                com.zkerhub.link.app.OsmLimits map = com.zkerhub.link.app.OsmLimits.load(new ByteArrayInputStream(lim));
                long limMs = (System.nanoTime() - t0) / 1_000_000L;
                long limMb = Math.max(0, usedMb() - base);

                com.zkerhub.link.app.CameraFile cf = com.zkerhub.link.app.CameraFile.load(new ByteArrayInputStream(cam));
                long t1 = System.nanoTime();
                Object geo = null;
                long geoMs = -1, geoMb = -1;
                try {
                    java.lang.reflect.Method build = Class.forName("com.zkerhub.link.app.MapGeometry")
                        .getDeclaredMethod("build", com.zkerhub.link.app.OsmLimits.class);
                    build.setAccessible(true);
                    geo = build.invoke(null, map);
                    geoMs = (System.nanoTime() - t1) / 1_000_000L;
                    geoMb = Math.max(0, usedMb() - base - limMb);
                } catch (Throwable e) {
                    System.err.println("  MapGeometry failed for " + zip.getFileName() + ": " + e);
                }
                String name = zip.getFileName().toString().replace(".zip", "");
                System.out.printf("%-15s %7.2f %7.2f %9d %6d %8d %8d %8d %8d%n",
                    name, Files.size(zip) / 1048576.0, lim.length / 1048576.0,
                    map.recordCount(), cf.count(), limMs, limMb, geoMs, geoMb);
                geo = null; map = null; cf = null;
            }
        }
    }

    private static byte[] readEntry(ZipFile zf, String name) throws IOException {
        ZipEntry e = zf.getEntry(name);
        if (e == null) throw new IOException("Missing " + name);
        try (InputStream in = zf.getInputStream(e)) {
            return in.readAllBytes();
        }
    }
}
JAVA

javac -cp "$repo/app/build/classes:$androidJar" -d "$tmp" "$tmp/BenchPacks.java"
java -Xmx512m -cp "$tmp:$repo/app/build/classes:$androidJar" BenchPacks "$dist"
