pragma Singleton
import QtQuick
import Quickshell

// One sampler per metric type, shared by every omwatch instance in the
// shell. Each bar instance (one per monitor, times however many widgets the
// layout holds) only registers interest here; the first interested instance
// starts the sampling and every one of them reads the same snapshot, so a
// dozen widgets still costs one /proc read and one nvidia-smi per tick.
//
// A metric's effective interval is the fastest interval any of its instances
// asked for; when the last instance goes away the sampler stops and its
// history is cleared, so a re-added widget starts from a clean graph.
Singleton {
  id: root

  property int defaultIntervalMs: 2000

  // Registered interest per metric: how many instances watch it and the
  // fastest interval they asked for (ms).
  property int cpuRequests: 0
  property int cpuIntervalMs: defaultIntervalMs
  property int memoryRequests: 0
  property int memoryIntervalMs: defaultIntervalMs
  property int gpuRequests: 0
  property int gpuIntervalMs: defaultIntervalMs
  property int diskRequests: 0
  property int diskIntervalMs: defaultIntervalMs
  property int netRequests: 0
  property int netIntervalMs: defaultIntervalMs
  property int tempRequests: 0
  property int tempIntervalMs: defaultIntervalMs

  function requestCount(metric) {
    switch (metric) {
      case "cpu": return cpuRequests
      case "memory": return memoryRequests
      case "gpu": return gpuRequests
      case "disk": return diskRequests
      case "net": return netRequests
      case "temp": return tempRequests
    }
    return 0
  }

  function acquire(metric, intervalMs) {
    applyRequest(metric, requestCount(metric) + 1, intervalMs)
  }

  function release(metric) {
    var count = requestCount(metric)
    if (count <= 0) return
    applyRequest(metric, count - 1, 0)
  }

  // count 0 stops the sampler and resets its interval to the default; while
  // instances hold the metric, the interval is the fastest one any of them
  // asked for (it only ever narrows until they all let go).
  function applyRequest(metric, count, intervalMs) {
    var ms = Number(intervalMs)
    if (!isFinite(ms) || ms < 250) ms = defaultIntervalMs
    ms = Math.min(ms, 60000)
    switch (metric) {
      case "cpu":
        cpuRequests = count
        cpuIntervalMs = count > 0 ? Math.min(ms, cpuIntervalMs) : defaultIntervalMs
        break
      case "memory":
        memoryRequests = count
        memoryIntervalMs = count > 0 ? Math.min(ms, memoryIntervalMs) : defaultIntervalMs
        break
      case "gpu":
        gpuRequests = count
        gpuIntervalMs = count > 0 ? Math.min(ms, gpuIntervalMs) : defaultIntervalMs
        break
      case "disk":
        diskRequests = count
        diskIntervalMs = count > 0 ? Math.min(ms, diskIntervalMs) : defaultIntervalMs
        break
      case "net":
        netRequests = count
        netIntervalMs = count > 0 ? Math.min(ms, netIntervalMs) : defaultIntervalMs
        break
      case "temp":
        tempRequests = count
        tempIntervalMs = count > 0 ? Math.min(ms, tempIntervalMs) : defaultIntervalMs
        break
    }
  }

  // Immediate re-read of one metric's sources (middle-click refresh).
  function resample(metric) {
    switch (metric) {
      case "cpu": cpuSampler.forceSample(); break
      case "memory": memorySampler.forceSample(); break
      case "gpu": gpuSampler.forceSample(); break
      case "disk": diskSampler.forceSample(); break
      case "net": netSampler.forceSample(); break
      case "temp": tempSampler.forceSample(); break
    }
  }

  readonly property alias cpu: cpuSampler
  readonly property alias memory: memorySampler
  readonly property alias gpu: gpuSampler
  readonly property alias disk: diskSampler
  readonly property alias net: netSampler
  readonly property alias temp: tempSampler

  CpuSampler {
    id: cpuSampler
    requests: root.cpuRequests
    intervalMs: root.cpuIntervalMs
  }

  MemorySampler {
    id: memorySampler
    requests: root.memoryRequests
    intervalMs: root.memoryIntervalMs
  }

  GpuSampler {
    id: gpuSampler
    requests: root.gpuRequests
    intervalMs: root.gpuIntervalMs
  }

  DiskSampler {
    id: diskSampler
    requests: root.diskRequests
    intervalMs: root.diskIntervalMs
  }

  NetSampler {
    id: netSampler
    requests: root.netRequests
    intervalMs: root.netIntervalMs
  }

  TempSampler {
    id: tempSampler
    requests: root.tempRequests
    intervalMs: root.tempIntervalMs
  }
}
