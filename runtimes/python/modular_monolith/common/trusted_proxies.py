from __future__ import annotations

import ipaddress
from typing import Union

_Network = Union[ipaddress.IPv4Network, ipaddress.IPv6Network]  # noqa: UP007
_Address = Union[ipaddress.IPv4Address, ipaddress.IPv6Address]  # noqa: UP007

_LOOPBACK: tuple[_Network, ...] = (ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128"))


def _parse_address(value: str) -> _Address | None:
    """`::ffff:10.0.0.1` and `10.0.0.1` are the same client."""
    try:
        address = ipaddress.ip_address(value.strip())
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


class TrustedProxies:
    """Resolves the real client address behind the gateway. X-Forwarded-For is read only when the connection
    comes from a trusted proxy, and entries are taken from the right until the first untrusted one, so a
    client cannot choose its own address (and rate-limit bucket) by sending the header itself."""

    def __init__(self, networks: tuple[_Network, ...] = ()) -> None:
        self._networks = _LOOPBACK + networks

    @staticmethod
    def parse(value: str | None) -> TrustedProxies:
        """Reads comma-separated IPs or CIDR ranges; loopback is always trusted."""
        networks: list[_Network] = []
        for raw in (value or "").split(","):
            entry = raw.strip()
            if not entry:
                continue
            address, _, prefix = entry.partition("/")
            parsed = _parse_address(address)
            try:
                if parsed is None:
                    raise ValueError(entry)
                networks.append(ipaddress.ip_network(f"{parsed}/{prefix}" if prefix else str(parsed), strict=False))
            except ValueError:
                raise ValueError(
                    f"ForwardedHeaders__TrustedProxies: '{entry}' is not an IP address or CIDR range."
                ) from None
        return TrustedProxies(tuple(networks))

    def _trusts(self, address: _Address) -> bool:
        return any(address.version == net.version and address in net for net in self._networks)

    def client_ip(self, peer: str, forwarded_for: str | None) -> str:
        """The address of the client that made the request."""
        client = _parse_address(peer)
        if client is None:
            return peer
        if not self._trusts(client):
            return str(client)
        for raw in reversed((forwarded_for or "").split(",")):
            hop = _parse_address(raw)
            if hop is None:
                break
            client = hop
            if not self._trusts(client):
                break
        return str(client)
