from __future__ import annotations

import time
from collections import OrderedDict
from collections.abc import Iterator, MutableMapping


class BoundedTTLMap[K, V](MutableMapping[K, V]):
    """Insertion-ordered bounded map; entries expire even when read repeatedly."""

    def __init__(self, max_size: int, ttl_sec: float):
        if max_size < 1 or ttl_sec <= 0:
            raise ValueError("Positive max_size and TTL required")
        self.max_size = max_size
        self.ttl_sec = ttl_sec
        self._data: OrderedDict[K, tuple[float, V]] = OrderedDict()

    def _prune(self) -> None:
        now = time.monotonic()
        while self._data:
            key = next(iter(self._data))
            if self._data[key][0] > now:
                break
            self._data.popitem(last=False)

    def __getitem__(self, key: K) -> V:
        self._prune()
        return self._data[key][1]

    def __setitem__(self, key: K, value: V) -> None:
        self._prune()
        self._data.pop(key, None)
        self._data[key] = (time.monotonic() + self.ttl_sec, value)
        while len(self._data) > self.max_size:
            self._data.popitem(last=False)

    def __delitem__(self, key: K) -> None:
        self._prune()
        del self._data[key]

    def __iter__(self) -> Iterator[K]:
        self._prune()
        return iter(tuple(self._data))

    def __len__(self) -> int:
        self._prune()
        return len(self._data)
