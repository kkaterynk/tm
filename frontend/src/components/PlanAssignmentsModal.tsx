"use client"

import { useEffect, useState } from "react"
import { Modal, Tabs, Stack, Group, NumberInput, SegmentedControl, Switch, Button, Table, Checkbox, Text, Badge, Progress, Alert, SimpleGrid, TextInput } from "@mantine/core"
import { notifications } from "@mantine/notifications"
import { planningApi, PlanResult, MemberProfileDto } from "../services/api"

interface Props {
    opened: boolean
    onClose: () => void
    boardId: string
    canEdit: boolean
    canManageMembers: boolean
    onApplied: () => void
}

const REASONS: Record<string, string> = {
    no_eligible_member: "No member has the required skills",
    insufficient_capacity: "Not enough capacity within the planning horizon",
}
const SKIP: Record<string, string> = { no_effort_estimate: "No effort estimate (forecast model unavailable and no executor estimate)" }

const skillsToText = (s: { name: string; level: number }[]) => s.map((x) => `${x.name}:${x.level}`).join(", ")
const textToSkills = (t: string) =>
    t.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
        const [name, lvl] = x.split(":").map((v) => v.trim())
        return { name: name.slice(0, 40), level: Math.min(5, Math.max(1, Math.round(Number(lvl) || 3))) }
    }).filter((x) => x.name)

export function PlanAssignmentsModal({ opened, onClose, boardId, canEdit, canManageMembers, onApplied }: Props) {
    const [horizonDays, setHorizonDays] = useState<number | "">(10)
    const [scope, setScope] = useState<"unassigned" | "all_open">("unassigned")
    const [cautious, setCautious] = useState(false)
    const [loading, setLoading] = useState(false)
    const [applying, setApplying] = useState(false)
    const [plan, setPlan] = useState<PlanResult | null>(null)
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [profiles, setProfiles] = useState<MemberProfileDto[]>([])
    const [draft, setDraft] = useState<Record<string, { cap: number | ""; skills: string }>>({})
    const [savingId, setSavingId] = useState<string | null>(null)

    const loadProfiles = async () => {
        const list = await planningApi.getProfiles(boardId)
        setProfiles(list)
        setDraft(Object.fromEntries(list.map((p) => [p.userId, { cap: p.capacityHoursPerWeek, skills: skillsToText(p.skills) }])))
    }

    useEffect(() => {
        if (opened) {
            setPlan(null)
            loadProfiles().catch(() => notifications.show({ title: "Error", message: "Failed to load team profiles", color: "red" }))
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [opened, boardId])

    const build = async () => {
        setLoading(true)
        try {
            const r = await planningApi.plan({ boardId, horizonDays: Number(horizonDays) || 10, scope, effortQuantile: cautious ? "p80" : "p50" })
            setPlan(r)
            setSelected(new Set(r.assignments.filter((a) => a.changed).map((a) => a.taskId)))
        } catch (e: any) {
            notifications.show({ title: "Failed to build the plan", message: e?.response?.data?.message ?? "Server error", color: "red" })
        } finally {
            setLoading(false)
        }
    }

    const apply = async () => {
        if (!plan) return
        const items = plan.assignments.filter((a) => selected.has(a.taskId)).map((a) => ({ taskId: a.taskId, assigneeId: a.assigneeId }))
        if (!items.length) return
        setApplying(true)
        try {
            const r = await planningApi.apply(boardId, items)
            notifications.show({
                title: "Plan applied",
                message: `Assigned: ${r.applied.length}${r.failed.length ? `, failed: ${r.failed.length}` : ""}`,
                color: r.failed.length ? "yellow" : "green",
            })
            onApplied()
            onClose()
        } catch (e: any) {
            notifications.show({ title: "Error", message: e?.response?.data?.message ?? "Failed to apply the plan", color: "red" })
        } finally {
            setApplying(false)
        }
    }

    const saveProfile = async (p: MemberProfileDto) => {
        const d = draft[p.userId]
        setSavingId(p.userId)
        try {
            await planningApi.saveProfile({ boardId, userId: p.userId, capacityHoursPerWeek: Number(d.cap) || 0, skills: textToSkills(d.skills) })
            notifications.show({ title: "Saved", message: p.name, color: "green" })
            await loadProfiles()
        } catch (e: any) {
            notifications.show({ title: "Error", message: e?.response?.data?.message ?? "Failed to save", color: "red" })
        } finally {
            setSavingId(null)
        }
    }

    const nameOf = (id: string | null) => (id ? plan?.members.find((m) => m.userId === id)?.name ?? profiles.find((p) => p.userId === id)?.name ?? "—" : "—")
    const toggle = (id: string) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })

    return (
        <Modal opened={opened} onClose={onClose} title="Optimized task allocation" size="xl">
            <Tabs defaultValue="plan">
                <Tabs.List>
                    <Tabs.Tab value="plan">Plan</Tabs.Tab>
                    <Tabs.Tab value="team">Team profiles</Tabs.Tab>
                </Tabs.List>

                <Tabs.Panel value="plan" pt="md">
                    <Stack>
                        <Group align="end">
                            <NumberInput label="Horizon (working days)" value={horizonDays} onChange={(v) => setHorizonDays(v === "" ? "" : Number(v))} min={1} max={60} w={170} />
                            <SegmentedControl
                                value={scope}
                                onChange={(v) => setScope(v as any)}
                                data={[{ value: "unassigned", label: "Unassigned only" }, { value: "all_open", label: "Replan all open" }]}
                            />
                            <Switch label="Cautious (p80)" checked={cautious} onChange={(e) => setCautious(e.currentTarget.checked)} />
                            <Button onClick={build} loading={loading}>Build plan</Button>
                        </Group>
                        <Text size="xs" c="dimmed">
                            The plan is only a proposal: nothing changes until you confirm it. It accounts for the effort forecast, skills, executor speed from history, current workload, capacity, priority and deadline.
                        </Text>

                        {plan && (
                            <>
                                {plan.warnings.map((w, i) => <Alert key={i} color="yellow">{w}</Alert>)}

                                <SimpleGrid cols={{ base: 2, sm: 4 }}>
                                    <Stat label="Assigned" value={`${plan.assignments.length} / ${plan.assignments.length + plan.unassigned.length}`} />
                                    <Stat label="Late tasks" value={String(plan.assignments.filter((a) => a.lateDays > 0).length)} />
                                    <Stat label="Max utilization" value={`${Math.round(Math.max(0, ...plan.members.map((m) => m.utilization)) * 100)}%`} />
                                    <Stat label="Avg. skill fit" value={plan.assignments.length ? (plan.assignments.reduce((s, a) => s + a.fit, 0) / plan.assignments.length).toFixed(2) : "—"} />
                                </SimpleGrid>

                                <Table striped withTableBorder>
                                    <Table.Thead>
                                        <Table.Tr>
                                            <Table.Th />
                                            <Table.Th>Task</Table.Th>
                                            <Table.Th>Current</Table.Th>
                                            <Table.Th>Proposed</Table.Th>
                                            <Table.Th>Hours</Table.Th>
                                            <Table.Th>Finish</Table.Th>
                                        </Table.Tr>
                                    </Table.Thead>
                                    <Table.Tbody>
                                        {plan.assignments.map((a) => (
                                            <Table.Tr key={a.taskId}>
                                                <Table.Td><Checkbox checked={selected.has(a.taskId)} onChange={() => toggle(a.taskId)} disabled={!canEdit} aria-label="Apply" /></Table.Td>
                                                <Table.Td>
                                                    <Text size="sm">{a.title}</Text>
                                                    {a.priority === 3 && <Badge size="xs" color="red">high</Badge>}
                                                </Table.Td>
                                                <Table.Td>{nameOf(a.currentAssigneeId)}</Table.Td>
                                                <Table.Td><b>{a.assigneeName}</b>{!a.changed && <Text span size="xs" c="dimmed"> (unchanged)</Text>}</Table.Td>
                                                <Table.Td>{a.hours}</Table.Td>
                                                <Table.Td>
                                                    {a.plannedFinish}
                                                    {a.lateDays > 0 && <Badge ml={6} size="xs" color="red">+{a.lateDays} d past due</Badge>}
                                                </Table.Td>
                                            </Table.Tr>
                                        ))}
                                    </Table.Tbody>
                                </Table>

                                {plan.unassigned.length > 0 && (
                                    <Alert color="orange" title="Could not be assigned">
                                        {plan.unassigned.map((u) => <Text size="sm" key={u.taskId}>• {u.title} — {REASONS[u.reason] ?? u.reason}</Text>)}
                                    </Alert>
                                )}
                                {plan.skipped.length > 0 && (
                                    <Alert color="gray" title="Skipped">
                                        {plan.skipped.map((u) => <Text size="sm" key={u.taskId}>• {u.title} — {SKIP[u.reason] ?? u.reason}</Text>)}
                                    </Alert>
                                )}

                                <Stack gap={6}>
                                    <Text fw={500} size="sm">Member workload (horizon {plan.horizonDays} days)</Text>
                                    {plan.members.map((m) => (
                                        <div key={m.userId}>
                                            <Group justify="space-between">
                                                <Text size="sm">{m.name}</Text>
                                                <Text size="xs" c="dimmed">existing {m.currentLoadHours} h + new {m.plannedHours} h of {m.capacityHours} h</Text>
                                            </Group>
                                            <Progress value={Math.min(100, m.utilization * 100)} color={m.utilization > 1 ? "red" : m.utilization > 0.85 ? "orange" : "blue"} />
                                        </div>
                                    ))}
                                </Stack>

                                <Group justify="flex-end">
                                    <Button variant="subtle" onClick={onClose}>Close</Button>
                                    <Button onClick={apply} loading={applying} disabled={!canEdit || selected.size === 0}>
                                        Apply selected ({selected.size})
                                    </Button>
                                </Group>
                            </>
                        )}
                    </Stack>
                </Tabs.Panel>

                <Tabs.Panel value="team" pt="md">
                    <Stack>
                        <Text size="xs" c="dimmed">
                            Capacity is hours per week; skills are "name:level 1–5", comma separated. Without a profile, 30 h/week and no skills are assumed.
                            Everyone can edit their own profile; others only by the owner or an admin.
                        </Text>
                        {profiles.map((p) => (
                            <Group key={p.userId} align="end" wrap="nowrap">
                                <Text w={140} size="sm" fw={500}>{p.name}</Text>
                                <NumberInput label="h/week" w={100} min={0} max={80} value={draft[p.userId]?.cap ?? ""} onChange={(v) => setDraft((d) => ({ ...d, [p.userId]: { ...d[p.userId], cap: v === "" ? "" : Number(v) } }))} />
                                <TextInput label="Skills" style={{ flex: 1 }} placeholder="backend:4, react:3" value={draft[p.userId]?.skills ?? ""} onChange={(e) => setDraft((d) => ({ ...d, [p.userId]: { ...d[p.userId], skills: e.currentTarget.value } }))} />
                                <Button variant="light" loading={savingId === p.userId} onClick={() => saveProfile(p)}>Save</Button>
                            </Group>
                        ))}
                    </Stack>
                </Tabs.Panel>
            </Tabs>
        </Modal>
    )
}

function Stat({ label, value }: { label: string; value: string }) {
    return (
        <div>
            <Text size="xs" c="dimmed">{label}</Text>
            <Text fw={600}>{value}</Text>
        </div>
    )
}
