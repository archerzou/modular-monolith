package io.modularmonolith.unit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.TrustedProxies;
import io.modularmonolith.common.domain.Uuids;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/** Shared-kernel hardening: time-ordered identifiers, trusted-proxy client addresses and paging. */
class ReviewHardeningUnitTests {
    @Test
    void uuidsAreVersion7AndOrderedByTime() {
        UUID earlier = Uuids.newUuid(1_700_000_000_000L);
        UUID later = Uuids.newUuid(1_700_000_000_001L);
        assertEquals(7, earlier.version());
        assertEquals(2, earlier.variant());
        assertEquals(1_700_000_000_000L, earlier.getMostSignificantBits() >>> 16);
        assertTrue(earlier.toString().compareTo(later.toString()) < 0);
        assertEquals(7, Uuids.newUuid().version());
    }

    @Test
    void trustedProxiesResolveTheRightmostUntrustedHop() {
        TrustedProxies loopback = TrustedProxies.loopbackOnly();
        assertEquals("203.0.113.9", loopback.clientIp("127.0.0.1", "198.51.100.1, 203.0.113.9"));
        assertEquals("203.0.113.9", loopback.clientIp("::ffff:127.0.0.1", " 203.0.113.9 "));
        assertEquals("127.0.0.1", loopback.clientIp("127.0.0.1", null));
        assertEquals("127.0.0.1", loopback.clientIp("127.0.0.1", "not-an-ip"));
        // An untrusted peer cannot pick its own address by sending the header.
        assertEquals("198.51.100.7", loopback.clientIp("198.51.100.7", "1.2.3.4"));
        assertEquals("unknown", loopback.clientIp(null, "1.2.3.4"));
        assertEquals("garbage", loopback.clientIp("garbage", "1.2.3.4"));

        TrustedProxies gateway = TrustedProxies.parse(" 10.0.0.0/8 , 2001:db8::1, ,172.16.0.5/32");
        assertEquals("203.0.113.9", gateway.clientIp("10.1.2.3", "203.0.113.9, 10.9.9.9"));
        assertEquals("203.0.113.9", gateway.clientIp("2001:db8::1", "203.0.113.9"));
        assertEquals("10.9.9.9", gateway.clientIp("172.16.0.5", "10.9.9.9"));
        assertEquals("172.16.0.6", gateway.clientIp("172.16.0.6", "10.9.9.9"));
        assertEquals("203.0.113.9", TrustedProxies.parse("10.0.0.0/9").clientIp("10.127.0.1", "203.0.113.9"));
        assertEquals("10.128.0.1", TrustedProxies.parse("10.0.0.0/9").clientIp("10.128.0.1", "203.0.113.9"));
        assertEquals("203.0.113.9", TrustedProxies.parse(null).clientIp("::1", "203.0.113.9"));

        for (String bad : List.of("proxy.local", "10.0.0.0/33", "10.0.0.0/-1", "10.0.0.0/x", "2001:db8::/129")) {
            IllegalStateException ex = assertThrows(IllegalStateException.class, () -> TrustedProxies.parse(bad));
            assertTrue(ex.getMessage().contains("ForwardedHeaders__TrustedProxies"));
        }
    }

    @Test
    void pagingIsClampedAndReportsNeighbours() {
        assertEquals(new PagedList.Paging(1, PagedList.DEFAULT_PAGE_SIZE), PagedList.normalize(null, null));
        assertEquals(new PagedList.Paging(1, 1), PagedList.normalize(-3, 0));
        assertEquals(new PagedList.Paging(4, PagedList.MAX_PAGE_SIZE), PagedList.normalize(4, 1000));
        assertEquals(20, new PagedList.Paging(3, 10).offset());
        assertEquals(214_748_364_600L, PagedList.normalize(Integer.MAX_VALUE, 1000).offset());

        PagedList<String> middle = PagedList.of(List.of("a", "b"), new PagedList.Paging(2, 2), 5);
        assertTrue(middle.hasNextPage());
        assertTrue(middle.hasPreviousPage());
        PagedList<String> last = PagedList.of(List.of("e"), new PagedList.Paging(3, 2), 5);
        assertFalse(last.hasNextPage());
        assertEquals(5, last.totalCount());
    }
}
