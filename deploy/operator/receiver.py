"""Receive OTLP/HTTP protobuf batches from one Social Harness deployment."""

import time
from collections import defaultdict
from math import isfinite

from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.metrics.v1.metrics_service_pb2 import ExportMetricsServiceRequest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from starlette.exceptions import HTTPException
from starlette.responses import Response

MAX_SERIES = 256


class Receiver:
    def __init__(self, service):
        self.service = service
        self.spans = defaultdict(lambda: [0, 0])
        self.metrics = {}
        self.traces_received = self.points_received = 0
        self.last = None

    def accepts(self, resource):
        return any(
            a.key == "service.name" and a.value.string_value == self.service
            for a in resource.attributes
        )

    async def ingest(self, request):
        if request.headers.get("content-type") != "application/x-protobuf":
            raise HTTPException(415)
        data = bytearray()
        async for part in request.stream():
            data.extend(part)
            if len(data) > 4 * 1024**2:
                raise HTTPException(413)
        before = self.traces_received + self.points_received
        try:
            if request.url.path == "/v1/traces":
                self.read_traces(ExportTraceServiceRequest.FromString(bytes(data)))
            else:
                self.read_metrics(ExportMetricsServiceRequest.FromString(bytes(data)))
        except DecodeError as exc:
            raise HTTPException(400) from exc
        if self.traces_received + self.points_received > before:
            self.last = time.time_ns() // 1_000_000
        return Response(b"", media_type="application/x-protobuf")

    def read_traces(self, batch):
        for group in batch.resource_spans:
            if not self.accepts(group.resource):
                continue
            for scope in group.scope_spans:
                for span in scope.spans:
                    if span.name not in self.spans and len(self.spans) >= MAX_SERIES:
                        continue
                    stats = self.spans[span.name]
                    stats[0] += 1
                    stats[1] += max(0, span.end_time_unix_nano - span.start_time_unix_nano)
                    self.traces_received += 1

    def read_metrics(self, batch):
        for group in batch.resource_metrics:
            if not self.accepts(group.resource):
                continue
            for scope in group.scope_metrics:
                for metric in scope.metrics:
                    kind = metric.WhichOneof("data")
                    if not kind:
                        continue
                    for point in getattr(metric, kind).data_points:
                        self.record(metric, point, kind)

    def record(self, metric, point, kind):
        if kind in {"gauge", "sum"}:
            field = point.WhichOneof("value")
            if field is None:
                return
            value = getattr(point, field)
            name = metric.name
        elif point.count and (kind == "summary" or point.HasField("sum")):
            name = metric.name + " (mean)"
            value = point.sum / point.count
        else:
            return
        if not isfinite(value):
            return
        labels = ", ".join(
            f"{a.key}={a.value.string_value}"
            for a in point.attributes
            if a.value.WhichOneof("value") == "string_value"
        )
        if labels:
            name += f" [{labels}]"
        if name not in self.metrics and len(self.metrics) >= MAX_SERIES:
            return
        self.metrics[name] = {"name": name, "value": value, "unit": metric.unit}
        self.points_received += 1

    def snapshot(self):
        return {
            "traces": self.traces_received,
            "metrics": self.points_received,
            "lastReceived": self.last,
            "measurements": list(self.metrics.values()),
            "spans": [
                {"name": k, "count": n, "meanMs": round(total / n / 1e6, 3)}
                for k, (n, total) in self.spans.items()
            ],
        }
