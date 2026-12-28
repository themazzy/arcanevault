package com.arcanevault.app;

import static org.junit.Assert.*;
import org.junit.Test;

public class CollectorTextTest {
    private static byte[] strip(int background, int text) {
        byte[] gray = new byte[CollectorText.WIDTH * CollectorText.HEIGHT];
        for (int i = 0; i < gray.length; i++) gray[i] = (byte)(i % 480 < 40 ? text : background);
        return gray;
    }

    @Test public void keepsDarkTextOnLightStrips() {
        byte[] out = CollectorText.normalize(strip(200, 40));
        assertEquals(0, out[0] & 255);
        assertEquals(255, out[100] & 255);
    }

    @Test public void invertsLightTextOnABlackBorder() {
        byte[] out = CollectorText.normalize(strip(20, 180));
        assertEquals(0, out[0] & 255);
        assertEquals(255, out[100] & 255);
    }

    @Test public void refusesFlatOrWrongSizedStrips() {
        assertNull(CollectorText.normalize(strip(120, 130)));
        assertNull(CollectorText.normalize(new byte[10]));
        assertNull(CollectorText.normalize(null));
    }
}
