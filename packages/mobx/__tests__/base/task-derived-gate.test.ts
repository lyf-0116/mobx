import { _getGlobalState, autorun, compareStructural, computed, observable } from "../../src/mobx"

type TimingStats = {
    n: number
    min: number
    p50: number
    p95: number
    p99: number
    max: number
    avg: number
}

function timingStats(values: number[]): TimingStats {
    const sorted = [...values].sort((a, b) => a - b)
    const percentile = (ratio: number) =>
        sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)))]
    return {
        n: values.length,
        min: Math.min(...values),
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        max: Math.max(...values),
        avg: values.reduce((sum, value) => sum + value, 0) / values.length
    }
}

function createReportGraph(derivedCount = 48) {
    const keyword = observable.box("")
    const rows = observable.box(
        Array.from({ length: 24 }, (_, index) => ({
            id: index,
            base: index * 10,
            label: `row-${index}`
        }))
    )
    const calls = Array.from({ length: derivedCount }, () => 0)
    const derived: any[] = Array.from({ length: derivedCount }, (_, index) =>
        computed(() => {
            calls[index] += 1
            const reportRows = rows.get()
            const row = reportRows[index % reportRows.length]
            if (index < 3) {
                return [keyword.get(), row.id, row.base + index]
            }
            return [row.id, row.base + index, row.label]
        })
    )
    const disposePage = autorun(() => {
        for (const value of derived) {
            value.get()
        }
    })
    return { keyword, rows, calls, derived, disposePage }
}

function runFiveHundredChanges(graph: ReturnType<typeof createReportGraph>) {
    const { keyword, calls, derived } = graph
    for (let warm = 0; warm < 30; warm += 1) {
        keyword.set(`warm-${warm}`)
    }
    calls.fill(0)

    const stableReferences = derived.map(value => value.get())
    const timings: number[] = []
    const recomputeCounts: number[] = []
    let maximumRecomputesPerChange = 0

    for (let change = 0; change < 500; change += 1) {
        const before = calls.slice()
        const start = performance.now()
        keyword.set(`input-${change}`)
        timings.push(performance.now() - start)

        const recomputes = calls.reduce((sum, count, index) => sum + count - before[index], 0)
        recomputeCounts.push(recomputes)
        maximumRecomputesPerChange = Math.max(maximumRecomputesPerChange, recomputes)
    }

    const afterReferences = derived.map(value => value.get())
    return {
        timings,
        recomputeCounts,
        maximumRecomputesPerChange,
        stableReferences,
        afterReferences
    }
}

test("report derived graph recomputes only the three direct keyword dependents", () => {
    const graph = createReportGraph()
    const result = runFiveHundredChanges(graph)
    const stats = timingStats(result.timings)

    expect(result.maximumRecomputesPerChange).toBe(3)
    expect(result.recomputeCounts.reduce((sum, count) => sum + count, 0)).toBe(1500)
    expect(graph.calls.slice(0, 3)).toEqual([500, 500, 500])
    expect(graph.calls.slice(3).reduce((sum, count) => sum + count, 0)).toBe(0)

    result.afterReferences.slice(3).forEach((reference, index) => {
        expect(reference).toBe(result.stableReferences.slice(3)[index])
    })

    console.log(
        "TASK_DERIVED_CHANGES",
        JSON.stringify({
            timing: stats,
            maximumRecomputesPerChange: result.maximumRecomputesPerChange
        })
    )

    graph.disposePage()
    expect(_getGlobalState().pendingReactions.length).toBe(0)
})

test("repeated list reads keep dependency graph size and cached references stable", () => {
    const graph = createReportGraph()
    runFiveHundredChanges(graph)
    const { derived, calls } = graph
    const callsBeforeListLoop = calls.slice()
    const list = observable.array(derived)

    const snapshot = derived.map(value => ({
        observing: value.observing_.length,
        observers: value.observers_?.size ?? 0,
        runId: value.runId_
    }))
    const roundTimings: number[] = []

    for (let round = 0; round < 800; round += 1) {
        const start = performance.now()
        let checksum = 0
        for (let index = 0; index < list.length; index += 1) {
            const value = list[index].get()
            checksum += Number(value[1])
        }
        roundTimings.push(performance.now() - start)
        expect(checksum).toBeGreaterThan(0)
    }

    const afterSnapshot = derived.map(value => ({
        observing: value.observing_.length,
        observers: value.observers_?.size ?? 0,
        runId: value.runId_
    }))

    expect(list.length).toBe(48)
    expect(afterSnapshot).toEqual(snapshot)
    expect(calls).toEqual(callsBeforeListLoop)
    expect(timingStats(roundTimings.slice(200)).p95).toBeLessThan(7)

    console.log("TASK_DERIVED_LIST_LOOP", JSON.stringify(timingStats(roundTimings.slice(200))))
    graph.disposePage()
})

test("nested derived values propagate through computed reads", () => {
    const base = observable.box(0)
    let innerCalls = 0
    let outerCalls = 0
    const inner = computed(() => {
        innerCalls += 1
        return base.get() * 2
    })
    const outer = computed(() => {
        outerCalls += 1
        return inner.get() + 1
    })
    const seen: number[] = []
    const dispose = autorun(() => seen.push(outer.get()))

    for (let value = 1; value <= 500; value += 1) {
        base.set(value)
    }

    expect(outer.get()).toBe(1001)
    expect(seen).toHaveLength(501)
    expect(seen.at(-1)).toBe(1001)
    expect(innerCalls).toBe(501)
    expect(outerCalls).toBe(501)
    dispose()
})

test("structural equality preserves an array reference after equal recomputation", () => {
    const source = observable.box([{ id: 1 }])
    let calls = 0
    const structural = computed(
        () => {
            calls += 1
            return source.get().map(item => ({ id: item.id }))
        },
        { equals: compareStructural }
    )

    let firstReference: unknown
    const disposePage = autorun(() => {
        firstReference = structural.get()
    })

    for (let change = 0; change < 500; change += 1) {
        source.set([{ id: 1 }])
        expect(structural.get()).toBe(firstReference)
    }

    expect(calls).toBe(501)
    disposePage()
})

test("a failed unobserved computed is retried on every subsequent direct read", () => {
    let shouldThrow = true
    let calls = 0
    const flaky = computed(() => {
        calls += 1
        if (shouldThrow) {
            throw new Error("direct temporary failure")
        }
        return "recovered"
    })

    expect(() => flaky.get()).toThrow("direct temporary failure")
    expect(() => flaky.get()).toThrow("direct temporary failure")
    expect(calls).toBe(2)

    shouldThrow = false
    expect(flaky.get()).toBe("recovered")
    expect(calls).toBe(3)
})

test("a failed observed computed is retried before and after its dependency changes", () => {
    let shouldThrow = true
    let calls = 0
    const source = observable.box(0)
    const flaky = computed(() => {
        calls += 1
        source.get()
        if (shouldThrow) {
            throw new Error("observed temporary failure")
        }
        return calls
    })
    const errors: string[] = []
    const disposePage = autorun(
        () => {
            try {
                flaky.get()
            } catch (error) {
                errors.push((error as Error).message)
            }
        },
        {
            onError: error => errors.push(`reaction:${(error as Error).message}`)
        }
    )

    expect(() => flaky.get()).toThrow("observed temporary failure")
    expect(() => flaky.get()).toThrow("observed temporary failure")
    expect(calls).toBe(3)

    shouldThrow = false
    source.set(1)

    expect(flaky.get()).toBe(4)
    expect(calls).toBe(4)
    expect(errors).toEqual(["observed temporary failure"])
    disposePage()
})

test("strict 500-change performance gate when MOBX_TASK_GATE_FULL is enabled", () => {
    if (process.env.MOBX_TASK_GATE_FULL !== "1") {
        return
    }

    const graph = createReportGraph()
    const result = runFiveHundredChanges(graph)
    const stats = timingStats(result.timings)

    expect(result.maximumRecomputesPerChange).toBe(3)
    expect(stats.p95).toBeLessThan(4)
    expect(stats.max).toBeLessThan(7)

    console.log("TASK_DERIVED_PERFORMANCE_GATE", JSON.stringify(stats))
    graph.disposePage()
})
