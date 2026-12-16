use crate::engine::edges::{select_fail_edge, select_pass_edge};
use crate::engine::expr::{is_terminal_state, MAX_TOTAL_EXECUTIONS};
use crate::engine::prompt::RetryContext;
use async_trait::async_trait;
use futures_util::stream::{FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn to_arr(val: Option<&Value>) -> Vec<Value> {
    match val {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a.clone(),
        Some(v) => vec![v.clone()],
    }
}

pub fn collect_downstream_steps(steps: &[Value], start_step_id: &str) -> HashSet<String> {
    let mut visited = HashSet::new();
    if start_step_id.is_empty() || is_terminal_state(start_step_id) {
        return visited;
    }
    let step_map: HashMap<&str, &Value> = steps
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()).map(|id| (id, s)))
        .collect();
    let mut stack = vec![start_step_id.to_string()];
    while let Some(id) = stack.pop() {
        if id.is_empty() || is_terminal_state(&id) || !visited.insert(id.clone()) {
            continue;
        }
        let Some(step) = step_map.get(id.as_str()) else {
            continue;
        };
        for pe in to_arr(step.pointer("/transitions/on_pass")) {
            if let Some(par) = pe.get("parallel").and_then(|v| v.as_array()) {
                for tgt in par {
                    if let Some(t) = tgt.as_str() {
                        if !is_terminal_state(t) && !visited.contains(t) {
                            stack.push(t.to_string());
                        }
                    }
                }
            } else if let Some(goto) = pe.get("goto").and_then(|v| v.as_str()) {
                if !is_terminal_state(goto) && !visited.contains(goto) {
                    stack.push(goto.to_string());
                }
            }
        }
    }
    visited
}

pub async fn wait_minimum_duration(
    started: Instant,
    min_ms: u64,
    is_aborted: &AtomicBool,
    slice_ms: u64,
) -> bool {
    let slice = slice_ms.max(10);
    loop {
        if is_aborted.load(Ordering::SeqCst) {
            return true;
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if elapsed_ms >= min_ms {
            return false;
        }
        let wait_ms = (min_ms - elapsed_ms).min(slice);
        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
    }
}

#[derive(Debug, Clone)]
pub struct GraphStepOutcome {
    pub outcome: String, // "passed" | "failed" | "abort"
    pub reason: String,
    pub human_comment: String,
    pub verification_results: Map<String, Value>,
    pub out_ctx: Value,
    pub eval_ctx: Value,
}

impl Default for GraphStepOutcome {
    fn default() -> Self {
        Self {
            outcome: "passed".to_string(),
            reason: String::new(),
            human_comment: String::new(),
            verification_results: Map::new(),
            out_ctx: Value::Object(Map::new()),
            eval_ctx: Value::Object(Map::new()),
        }
    }
}

#[derive(Debug, Clone)]
pub enum ExhaustedAction {
    Continue,
    Abort { reason: Option<String>, terminal: Option<String> },
    Goto { goto: String, retry_context: Option<RetryContext> },
}

#[derive(Debug, Clone)]
pub enum BoundsAction {
    Continue,
    Abort { reason: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGraphResult {
    pub ok: bool,
    pub aborted: bool,
    pub terminal: String,
    pub reason: String,
    pub completed_steps: Vec<String>,
    pub retry_counts: HashMap<String, usize>,
    pub step_run_counts: HashMap<String, usize>,
}

#[async_trait]
pub trait GraphHooks: Send + Sync {
    async fn run_step(&self, step: Value, retry_context: Option<RetryContext>) -> GraphStepOutcome;
    fn is_aborted(&self) -> bool {
        false
    }
    async fn on_resume_skip(&self, _step: &Value) -> Option<Value> {
        None
    }
    async fn on_fork(&self, _step: &Value, _targets: &[String]) {}
    async fn on_join_wait(&self, _join_step: &Value, _missing_parents: &[String]) {}
    async fn on_join_ready(&self, _join_step: &Value, _join_mode: &str, _arrived: &[String]) {}
    async fn on_reset_downstream(&self, _target_id: &str, _downstream: &HashSet<String>) {}
    async fn on_retry(
        &self,
        from_step: &Value,
        target_step: &Value,
        fail_edge: &Value,
        attempt: usize,
        max_retries: usize,
        res: &GraphStepOutcome,
    ) -> RetryContext {
        let _ = (target_step, fail_edge);
        RetryContext {
            attempt: Some(attempt),
            max: Some(max_retries),
            from_step: from_step.get("id").and_then(|v| v.as_str()).map(String::from),
            reason: if res.reason.is_empty() {
                None
            } else {
                Some(res.reason.clone())
            },
            human_comment: if res.human_comment.is_empty() {
                None
            } else {
                Some(res.human_comment.clone())
            },
            inject: None,
            injected_files: Vec::new(),
            escalated_executor: None,
        }
    }
    async fn on_exhausted(
        &self,
        _from_step: &Value,
        _fail_edge: &Value,
        ex_target: &str,
        _attempt: usize,
        _max_retries: usize,
        _res: &GraphStepOutcome,
        step_ids: &HashSet<String>,
    ) -> ExhaustedAction {
        if ex_target == "END" {
            ExhaustedAction::Goto {
                goto: "END".to_string(),
                retry_context: None,
            }
        } else if is_terminal_state(ex_target) {
            ExhaustedAction::Abort {
                reason: None,
                terminal: Some(ex_target.to_string()),
            }
        } else if step_ids.contains(ex_target) {
            ExhaustedAction::Goto {
                goto: ex_target.to_string(),
                retry_context: None,
            }
        } else {
            ExhaustedAction::Abort {
                reason: None,
                terminal: Some("ABORT".to_string()),
            }
        }
    }
    async fn on_bounds_exceeded(&self, step: &Value, max_runs: usize) -> BoundsAction {
        let sid = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
        BoundsAction::Abort {
            reason: format!("Step \"{sid}\" exceeded bounds.max ({max_runs})"),
        }
    }
    async fn on_terminal(&self, _step: &Value, _terminal: &str, _reason: &str) {}
}

#[derive(Debug, Clone)]
struct Token {
    id: usize,
    current_step_id: String,
    retry_context: Option<RetryContext>,
    epoch: usize,
}

#[derive(Debug, Clone)]
struct WaitingJoin {
    arrived: HashSet<String>,
}

struct StepMsg {
    token_id: usize,
    epoch: usize,
    step: Value,
    res: GraphStepOutcome,
}

pub async fn execute_workflow_graph(
    doc: &Value,
    hooks: Arc<dyn GraphHooks>,
    start_step_id: Option<&str>,
    initial_completed_steps: Vec<String>,
    initial_retry_counts: HashMap<String, usize>,
    initial_step_run_counts: HashMap<String, usize>,
    max_total_executions: Option<usize>,
) -> WorkflowGraphResult {
    let steps: Vec<Value> = doc
        .get("steps")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|s| s.get("id").and_then(|v| v.as_str()).map(|x| !x.is_empty()).unwrap_or(false))
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let mut retry_counts = initial_retry_counts;
    let mut step_run_counts = initial_step_run_counts;

    if steps.is_empty() {
        return WorkflowGraphResult {
            ok: true,
            aborted: false,
            terminal: "END".to_string(),
            reason: String::new(),
            completed_steps: initial_completed_steps,
            retry_counts,
            step_run_counts,
        };
    }

    let step_map: HashMap<String, Value> = steps
        .iter()
        .map(|s| (s.get("id").unwrap().as_str().unwrap().to_string(), s.clone()))
        .collect();
    let step_ids: HashSet<String> = step_map.keys().cloned().collect();

    let resolved_start = start_step_id
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| steps[0].get("id").unwrap().as_str().unwrap().to_string());

    if !step_map.contains_key(&resolved_start) {
        return WorkflowGraphResult {
            ok: false,
            aborted: false,
            terminal: "ABORT".to_string(),
            reason: format!("Start step not found: {resolved_start}"),
            completed_steps: Vec::new(),
            retry_counts,
            step_run_counts,
        };
    }

    // Build incoming on_pass parent list (exact DAG parent tracking, never on_fail)
    let mut incoming_pass_parents: HashMap<String, Vec<String>> = HashMap::new();
    for s in &steps {
        let sid = s.get("id").unwrap().as_str().unwrap().to_string();
        for pe in to_arr(s.pointer("/transitions/on_pass")) {
            let targets: Vec<String> = if let Some(par) = pe.get("parallel").and_then(|v| v.as_array()) {
                par.iter().filter_map(|x| x.as_str().map(String::from)).collect()
            } else if let Some(goto) = pe.get("goto").and_then(|v| v.as_str()) {
                vec![goto.to_string()]
            } else {
                Vec::new()
            };
            for tgt in targets {
                if is_terminal_state(&tgt) || !step_map.contains_key(&tgt) {
                    continue;
                }
                let list = incoming_pass_parents.entry(tgt).or_default();
                if !list.contains(&sid) {
                    list.push(sid.clone());
                }
            }
        }
    }

    let mut downstream_cache: HashMap<String, HashSet<String>> = HashMap::new();

    let mut completed_steps: HashSet<String> = initial_completed_steps.into_iter().collect();
    let mut resume_skip_set: HashSet<String> = completed_steps.clone();
    let max_execs = max_total_executions.unwrap_or(MAX_TOTAL_EXECUTIONS);

    let mut active_tokens: HashMap<usize, Token> = HashMap::new();
    let mut waiting_joins: HashMap<String, WaitingJoin> = HashMap::new();
    let mut fired_joins: HashSet<String> = HashSet::new();
    let mut next_token_id = 1usize;
    let mut current_epoch = 0usize;
    let mut total_executions = 0usize;
    let mut fatal_outcome: Option<(String, String, bool)> = None; // (terminal, reason, aborted)

    let mut pending_launches: Vec<usize> = Vec::new();
    let mut futs: FuturesUnordered<Pin<Box<dyn Future<Output = StepMsg> + Send>>> =
        FuturesUnordered::new();

    // Helper closures implemented as free functions over CoordinatorState
    struct State<'a> {
        steps: &'a [Value],
        step_map: &'a HashMap<String, Value>,
        step_ids: &'a HashSet<String>,
        incoming_pass_parents: &'a HashMap<String, Vec<String>>,
        downstream_cache: &'a mut HashMap<String, HashSet<String>>,
        completed_steps: &'a mut HashSet<String>,
        resume_skip_set: &'a mut HashSet<String>,
        retry_counts: &'a mut HashMap<String, usize>,
        step_run_counts: &'a mut HashMap<String, usize>,
        active_tokens: &'a mut HashMap<usize, Token>,
        waiting_joins: &'a mut HashMap<String, WaitingJoin>,
        fired_joins: &'a mut HashSet<String>,
        next_token_id: &'a mut usize,
        current_epoch: &'a mut usize,
        total_executions: &'a mut usize,
        max_execs: usize,
        fatal_outcome: &'a mut Option<(String, String, bool)>,
        pending_launches: &'a mut Vec<usize>,
        hooks: &'a Arc<dyn GraphHooks>,
    }

    fn ds_for<'a>(st: &'a mut State<'_>, sid: &str) -> HashSet<String> {
        if let Some(c) = st.downstream_cache.get(sid) {
            return c.clone();
        }
        let ds = collect_downstream_steps(st.steps, sid);
        st.downstream_cache.insert(sid.to_string(), ds.clone());
        ds
    }

    fn set_fatal(st: &mut State<'_>, terminal: &str, reason: &str, aborted: bool) {
        if st.fatal_outcome.is_none() {
            *st.fatal_outcome = Some((terminal.to_string(), reason.to_string(), aborted));
        }
    }

    fn compute_still_reachable_parents(
        st: &mut State<'_>,
        target_id: &str,
        arrived: &HashSet<String>,
        retiring_token_id: Option<usize>,
    ) -> Vec<String> {
        let Some(parents) = st.incoming_pass_parents.get(target_id).cloned() else {
            return Vec::new();
        };
        let missing: Vec<String> = parents
            .into_iter()
            .filter(|p| !arrived.contains(p))
            .collect();
        if missing.is_empty() {
            return Vec::new();
        }

        let active_roots: Vec<String> = st
            .active_tokens
            .values()
            .filter(|tok| tok.epoch == *st.current_epoch && Some(tok.id) != retiring_token_id)
            .map(|tok| tok.current_step_id.clone())
            .collect();
        let waiting_roots: Vec<String> = st
            .waiting_joins
            .iter()
            .filter(|(w_id, w)| w_id.as_str() != target_id && !w.arrived.is_empty() && !st.fired_joins.contains(*w_id))
            .map(|(w_id, _)| w_id.clone())
            .collect();

        let mut reachable = Vec::new();
        for p in missing {
            let mut found = false;
            for r in &active_roots {
                if ds_for(st, r).contains(&p) {
                    found = true;
                    break;
                }
            }
            if !found {
                for r in &waiting_roots {
                    if ds_for(st, r).contains(&p) {
                        found = true;
                        break;
                    }
                }
            }
            if found {
                reachable.push(p);
            }
        }
        reachable
    }

    async fn apply_downstream_reset(
        st: &mut State<'_>,
        target_id: &str,
        initiator_token_id: usize,
    ) {
        let downstream = ds_for(st, target_id);
        let has_sibling_in_downstream = st.active_tokens.values().any(|tok| {
            tok.epoch == *st.current_epoch
                && tok.id != initiator_token_id
                && downstream.contains(&tok.current_step_id)
        });

        if has_sibling_in_downstream {
            *st.current_epoch += 1;
            let new_epoch = *st.current_epoch;
            if let Some(tok) = st.active_tokens.get_mut(&initiator_token_id) {
                tok.epoch = new_epoch;
            }
            st.active_tokens
                .retain(|id, tok| *id == initiator_token_id || tok.epoch == new_epoch);
            for d_id in &downstream {
                st.waiting_joins.remove(d_id);
            }
        } else {
            let mut empty_joins = Vec::new();
            for d_id in &downstream {
                if let Some(w) = st.waiting_joins.get_mut(d_id) {
                    w.arrived.retain(|p| !downstream.contains(p));
                    if w.arrived.is_empty() {
                        empty_joins.push(d_id.clone());
                    }
                }
            }
            for ej in empty_joins {
                st.waiting_joins.remove(&ej);
            }
        }

        for d_id in &downstream {
            st.completed_steps.remove(d_id);
            st.resume_skip_set.remove(d_id);
            st.fired_joins.remove(d_id);
        }
        st.hooks.on_reset_downstream(target_id, &downstream).await;
    }

    async fn deliver_pass_arrival(
        st: &mut State<'_>,
        src_id: &str,
        target_id: &str,
        retiring_token_id: Option<usize>,
    ) -> &'static str {
        let parents = st
            .incoming_pass_parents
            .get(target_id)
            .cloned()
            .unwrap_or_default();
        if parents.len() <= 1 {
            return "launch";
        }
        if st.fired_joins.contains(target_id) {
            return "retire";
        }
        let Some(join_step) = st.step_map.get(target_id).cloned() else {
            return "retire";
        };
        let join_mode = join_step
            .pointer("/trigger/join")
            .and_then(|v| v.as_str())
            .unwrap_or("all");

        let arrived_snapshot = {
            let entry = st
                .waiting_joins
                .entry(target_id.to_string())
                .or_insert_with(|| WaitingJoin {
                    arrived: HashSet::new(),
                });
            entry.arrived.insert(src_id.to_string());
            entry.arrived.clone()
        };

        if join_mode == "any" {
            st.waiting_joins.remove(target_id);
            st.fired_joins.insert(target_id.to_string());
            let arr_vec: Vec<String> = arrived_snapshot.into_iter().collect();
            st.hooks.on_join_ready(&join_step, "any", &arr_vec).await;
            return "launch";
        }

        let still_reachable =
            compute_still_reachable_parents(st, target_id, &arrived_snapshot, retiring_token_id);
        if still_reachable.is_empty() {
            st.waiting_joins.remove(target_id);
            st.fired_joins.insert(target_id.to_string());
            let arr_vec: Vec<String> = arrived_snapshot.into_iter().collect();
            st.hooks.on_join_ready(&join_step, "all", &arr_vec).await;
            return "launch";
        }

        st.hooks.on_join_wait(&join_step, &still_reachable).await;
        "park"
    }

    async fn recheck_waiting_joins(st: &mut State<'_>) {
        loop {
            if st.fatal_outcome.is_some() {
                break;
            }
            let keys: Vec<String> = st.waiting_joins.keys().cloned().collect();
            let mut progressed = false;
            for join_id in keys {
                let Some(entry) = st.waiting_joins.get(&join_id).cloned() else {
                    continue;
                };
                if st.fired_joins.contains(&join_id) {
                    st.waiting_joins.remove(&join_id);
                    continue;
                }
                let Some(join_step) = st.step_map.get(&join_id).cloned() else {
                    st.waiting_joins.remove(&join_id);
                    continue;
                };
                let still_reachable =
                    compute_still_reachable_parents(st, &join_id, &entry.arrived, None);
                if still_reachable.is_empty() {
                    st.waiting_joins.remove(&join_id);
                    st.fired_joins.insert(join_id.clone());
                    let arr_vec: Vec<String> = entry.arrived.into_iter().collect();
                    st.hooks.on_join_ready(&join_step, "all", &arr_vec).await;
                    let tid = *st.next_token_id;
                    *st.next_token_id += 1;
                    st.active_tokens.insert(
                        tid,
                        Token {
                            id: tid,
                            current_step_id: join_id,
                            retry_context: None,
                            epoch: *st.current_epoch,
                        },
                    );
                    st.pending_launches.push(tid);
                    progressed = true;
                }
            }
            if !progressed {
                break;
            }
        }
    }

    fn retire_token(st: &mut State<'_>, token_id: usize) {
        st.active_tokens.remove(&token_id);
    }

    async fn handle_pass_transition(
        st: &mut State<'_>,
        token_id: usize,
        from_step: &Value,
        pass_edge: Option<Value>,
        eval_ctx: &Value,
    ) {
        let from_id = from_step.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let Some(pe) = pass_edge else {
            retire_token(st, token_id);
            recheck_waiting_joins(st).await;
            return;
        };

        if let Some(par_arr) = pe.get("parallel").and_then(|v| v.as_array()) {
            let mut seen = HashSet::new();
            let mut targets = Vec::new();
            for t in par_arr {
                if let Some(ts) = t.as_str() {
                    if !ts.is_empty() && seen.insert(ts.to_string()) {
                        targets.push(ts.to_string());
                    }
                }
            }
            st.hooks.on_fork(from_step, &targets).await;

            // Validate before mutating
            let mut valid_targets = Vec::new();
            for target_id in &targets {
                if target_id == "END" {
                    continue;
                }
                if is_terminal_state(target_id) {
                    retire_token(st, token_id);
                    let r = format!("Parallel branch hit terminal \"{target_id}\"");
                    st.hooks.on_terminal(from_step, target_id, &r).await;
                    set_fatal(st, target_id, &r, false);
                    return;
                }
                if !st.step_map.contains_key(target_id) {
                    retire_token(st, token_id);
                    let r = format!("Parallel target step \"{target_id}\" not found");
                    set_fatal(st, "ABORT", &r, false);
                    return;
                }
                valid_targets.push(target_id.clone());
            }

            // Phase 1: create tokens for single-parent targets before evaluating joins
            let mut created: Vec<usize> = Vec::new();
            let mut deferred_joins: Vec<String> = Vec::new();
            for target_id in &valid_targets {
                let pcount = st
                    .incoming_pass_parents
                    .get(target_id)
                    .map(|v| v.len())
                    .unwrap_or(0);
                if pcount <= 1 {
                    let tid = *st.next_token_id;
                    *st.next_token_id += 1;
                    st.active_tokens.insert(
                        tid,
                        Token {
                            id: tid,
                            current_step_id: target_id.clone(),
                            retry_context: None,
                            epoch: *st.current_epoch,
                        },
                    );
                    created.push(tid);
                } else {
                    deferred_joins.push(target_id.clone());
                }
            }

            // Retire parent before deferred join checks
            retire_token(st, token_id);

            // Phase 2: evaluate multi-parent join targets
            for join_id in deferred_joins {
                let verdict = deliver_pass_arrival(st, from_id, &join_id, Some(token_id)).await;
                if verdict == "launch" {
                    let tid = *st.next_token_id;
                    *st.next_token_id += 1;
                    st.active_tokens.insert(
                        tid,
                        Token {
                            id: tid,
                            current_step_id: join_id,
                            retry_context: None,
                            epoch: *st.current_epoch,
                        },
                    );
                    created.push(tid);
                }
            }

            for tid in created {
                st.pending_launches.push(tid);
            }
            recheck_waiting_joins(st).await;
            return;
        }

        let target_id = pe.get("goto").and_then(|v| v.as_str()).unwrap_or("").trim();
        if target_id.is_empty() || target_id == "END" {
            retire_token(st, token_id);
            recheck_waiting_joins(st).await;
            return;
        }
        if is_terminal_state(target_id) {
            retire_token(st, token_id);
            let r = format!("Reached terminal state \"{target_id}\"");
            st.hooks.on_terminal(from_step, target_id, &r).await;
            set_fatal(st, target_id, &r, false);
            return;
        }
        if !st.step_map.contains_key(target_id) {
            retire_token(st, token_id);
            let r = format!("Target step \"{target_id}\" not found");
            set_fatal(st, "ABORT", &r, false);
            return;
        }

        let verdict = deliver_pass_arrival(st, from_id, target_id, Some(token_id)).await;
        if verdict != "launch" {
            retire_token(st, token_id);
            recheck_waiting_joins(st).await;
            return;
        }

        if let Some(tok) = st.active_tokens.get_mut(&token_id) {
            tok.current_step_id = target_id.to_string();
            tok.retry_context = None;
        }
        let _ = eval_ctx;
        st.pending_launches.push(token_id);
        recheck_waiting_joins(st).await;
    }

    fn clear_per_attempt_retries(st: &mut State<'_>, step: &Value) {
        let sid = step.get("id").and_then(|v| v.as_str()).unwrap_or("");
        for fe in to_arr(step.pointer("/transitions/on_fail")) {
            let scope = fe
                .pointer("/bounds/scope")
                .and_then(|v| v.as_str())
                .unwrap_or("per_run");
            if scope == "per_attempt" {
                let goto = fe.get("goto").and_then(|v| v.as_str()).unwrap_or("");
                let edge_key = fe
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("{sid}->{goto}"));
                st.retry_counts.remove(&edge_key);
            }
        }
    }

    // Create initial root token
    let root_id = next_token_id;
    next_token_id += 1;
    active_tokens.insert(
        root_id,
        Token {
            id: root_id,
            current_step_id: resolved_start,
            retry_context: None,
            epoch: current_epoch,
        },
    );
    pending_launches.push(root_id);

    let mut st = State {
        steps: &steps,
        step_map: &step_map,
        step_ids: &step_ids,
        incoming_pass_parents: &incoming_pass_parents,
        downstream_cache: &mut downstream_cache,
        completed_steps: &mut completed_steps,
        resume_skip_set: &mut resume_skip_set,
        retry_counts: &mut retry_counts,
        step_run_counts: &mut step_run_counts,
        active_tokens: &mut active_tokens,
        waiting_joins: &mut waiting_joins,
        fired_joins: &mut fired_joins,
        next_token_id: &mut next_token_id,
        current_epoch: &mut current_epoch,
        total_executions: &mut total_executions,
        max_execs,
        fatal_outcome: &mut fatal_outcome,
        pending_launches: &mut pending_launches,
        hooks: &hooks,
    };

    loop {
        // Process all pending token launches synchronously up to spawn point
        while !st.pending_launches.is_empty() {
            let queue = std::mem::take(st.pending_launches);
            for token_id in queue {
                if st.fatal_outcome.is_some() || st.hooks.is_aborted() {
                    retire_token(&mut st, token_id);
                    if st.hooks.is_aborted() {
                        set_fatal(&mut st, "ABORT", "Aborted", true);
                    }
                    continue;
                }
                let Some(token) = st.active_tokens.get(&token_id).cloned() else {
                    continue;
                };
                if token.epoch != *st.current_epoch {
                    retire_token(&mut st, token_id);
                    continue;
                }

                let step_id = token.current_step_id.clone();
                if step_id.is_empty() || step_id == "END" {
                    retire_token(&mut st, token_id);
                    recheck_waiting_joins(&mut st).await;
                    continue;
                }
                if is_terminal_state(&step_id) {
                    retire_token(&mut st, token_id);
                    let r = format!("Reached terminal state \"{step_id}\"");
                    set_fatal(&mut st, &step_id, &r, false);
                    continue;
                }

                let Some(step) = st.step_map.get(&step_id).cloned() else {
                    retire_token(&mut st, token_id);
                    let r = format!("Step not found: {step_id}");
                    set_fatal(&mut st, "ABORT", &r, false);
                    continue;
                };

                // Resume fast-forward
                if st.resume_skip_set.contains(&step_id) && token.retry_context.is_none() {
                    st.resume_skip_set.remove(&step_id);
                    let hook_pass = st.hooks.on_resume_skip(&step).await;
                    let pass_edge = if hook_pass.is_some() {
                        hook_pass
                    } else {
                        select_pass_edge(&step, &Value::Object(Map::new())).edge
                    };
                    handle_pass_transition(
                        &mut st,
                        token_id,
                        &step,
                        pass_edge,
                        &Value::Object(Map::new()),
                    )
                    .await;
                    continue;
                }

                // Step bounds check
                if let Some(max_runs) = step
                    .pointer("/bounds/max")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                {
                    let used = *st.step_run_counts.get(&step_id).unwrap_or(&0);
                    if used >= max_runs {
                        match st.hooks.on_bounds_exceeded(&step, max_runs).await {
                            BoundsAction::Continue => {}
                            BoundsAction::Abort { reason } => {
                                retire_token(&mut st, token_id);
                                set_fatal(&mut st, "ABORT", &reason, false);
                                continue;
                            }
                        }
                    }
                }

                *st.total_executions += 1;
                if *st.total_executions > st.max_execs {
                    retire_token(&mut st, token_id);
                    let r = format!(
                        "Workflow exceeded max executions ({})",
                        st.max_execs
                    );
                    set_fatal(&mut st, "ABORT", &r, false);
                    continue;
                }

                let prev_cnt = *st.step_run_counts.get(&step_id).unwrap_or(&0);
                st.step_run_counts.insert(step_id.clone(), prev_cnt + 1);

                let hooks_clone = Arc::clone(st.hooks);
                let retry_ctx = token.retry_context.clone();
                let tok_epoch = token.epoch;
                futs.push(Box::pin(async move {
                    let res = hooks_clone.run_step(step.clone(), retry_ctx).await;
                    StepMsg {
                        token_id,
                        epoch: tok_epoch,
                        step,
                        res,
                    }
                }));
            }
        }

        if futs.is_empty() {
            recheck_waiting_joins(&mut st).await;
            if st.pending_launches.is_empty() {
                if st.fatal_outcome.is_none() && !st.waiting_joins.is_empty() {
                    let stuck: Vec<String> = st.waiting_joins.keys().cloned().collect();
                    let r = format!("Deadlocked waiting join(s): {}", stuck.join(", "));
                    set_fatal(&mut st, "ABORT", &r, false);
                }
                break;
            }
            continue;
        }

        if let Some(msg) = futs.next().await {
            let token_id = msg.token_id;
            let Some(tok) = st.active_tokens.get(&token_id).cloned() else {
                continue;
            };
            if tok.epoch != msg.epoch || msg.epoch != *st.current_epoch || st.fatal_outcome.is_some() {
                retire_token(&mut st, token_id);
                continue;
            }
            if st.hooks.is_aborted() || msg.res.outcome == "abort" {
                retire_token(&mut st, token_id);
                let r = if msg.res.reason.is_empty() {
                    "Aborted".to_string()
                } else {
                    msg.res.reason.clone()
                };
                set_fatal(&mut st, "ABORT", &r, true);
                continue;
            }

            let step = msg.step;
            let step_id = step.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();

            if msg.res.outcome == "passed" {
                st.completed_steps.insert(step_id.clone());
                clear_per_attempt_retries(&mut st, &step);
                let pass_edge = select_pass_edge(&step, &msg.res.eval_ctx).edge;
                handle_pass_transition(&mut st, token_id, &step, pass_edge, &msg.res.eval_ctx)
                    .await;
                continue;
            }

            // Failed outcome
            let fail_edge_opt = select_fail_edge(&step, &msg.res.eval_ctx).edge;
            let Some(fail_edge) = fail_edge_opt else {
                retire_token(&mut st, token_id);
                let r = if msg.res.reason.is_empty() {
                    format!("Step \"{step_id}\" failed with no on_fail transition.")
                } else {
                    msg.res.reason.clone()
                };
                set_fatal(&mut st, "ABORT", &r, false);
                continue;
            };

            let goto = fail_edge
                .get("goto")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if goto.is_empty() || goto == "END" {
                retire_token(&mut st, token_id);
                recheck_waiting_joins(&mut st).await;
                continue;
            }
            if goto == "ABORT" {
                retire_token(&mut st, token_id);
                let r = if msg.res.reason.is_empty() {
                    "Transitioned to ABORT".to_string()
                } else {
                    msg.res.reason.clone()
                };
                st.hooks.on_terminal(&step, "ABORT", &r).await;
                set_fatal(&mut st, "ABORT", &r, false);
                continue;
            }

            let edge_key = fail_edge
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("{step_id}->{goto}"));
            let max_retries = fail_edge
                .pointer("/bounds/max")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);

            if goto == "HUMAN_ESCALATION" {
                let attempt = st.retry_counts.get(&edge_key).copied().unwrap_or(0);
                let max_r = max_retries.unwrap_or(0);
                match st
                    .hooks
                    .on_exhausted(
                        &step,
                        &fail_edge,
                        "HUMAN_ESCALATION",
                        attempt,
                        max_r,
                        &msg.res,
                        st.step_ids,
                    )
                    .await
                {
                    ExhaustedAction::Continue => {
                        st.completed_steps.insert(step_id.clone());
                        clear_per_attempt_retries(&mut st, &step);
                        let pass_edge = select_pass_edge(&step, &msg.res.eval_ctx).edge;
                        handle_pass_transition(
                            &mut st,
                            token_id,
                            &step,
                            pass_edge,
                            &msg.res.eval_ctx,
                        )
                        .await;
                    }
                    ExhaustedAction::Goto {
                        goto: next_goto,
                        retry_context,
                    } => {
                        if next_goto == "END" {
                            retire_token(&mut st, token_id);
                            recheck_waiting_joins(&mut st).await;
                        } else if !st.step_map.contains_key(&next_goto) {
                            retire_token(&mut st, token_id);
                            let r = format!("onExhausted target \"{next_goto}\" not found");
                            set_fatal(&mut st, "ABORT", &r, false);
                        } else {
                            apply_downstream_reset(&mut st, &next_goto, token_id).await;
                            if let Some(t) = st.active_tokens.get_mut(&token_id) {
                                t.current_step_id = next_goto;
                                t.retry_context = retry_context;
                            }
                            st.pending_launches.push(token_id);
                            recheck_waiting_joins(&mut st).await;
                        }
                    }
                    ExhaustedAction::Abort { reason, terminal } => {
                        retire_token(&mut st, token_id);
                        let term = terminal.unwrap_or_else(|| "HUMAN_ESCALATION".to_string());
                        let r = reason.unwrap_or_else(|| {
                            if msg.res.reason.is_empty() {
                                format!("Step \"{step_id}\" escalated to {term}")
                            } else {
                                msg.res.reason.clone()
                            }
                        });
                        st.hooks.on_terminal(&step, &term, &r).await;
                        set_fatal(&mut st, &term, &r, false);
                    }
                }
                continue;
            }

            let attempt = st.retry_counts.get(&edge_key).copied().unwrap_or(0) + 1;
            if let Some(max_r) = max_retries {
                if attempt > max_r {
                    let ex_target = fail_edge
                        .pointer("/onExhausted/goto")
                        .or_else(|| fail_edge.get("onExhausted").filter(|v| v.is_string()))
                        .and_then(|v| v.as_str())
                        .unwrap_or("ABORT");
                    match st
                        .hooks
                        .on_exhausted(
                            &step,
                            &fail_edge,
                            ex_target,
                            attempt - 1,
                            max_r,
                            &msg.res,
                            st.step_ids,
                        )
                        .await
                    {
                        ExhaustedAction::Continue => {
                            st.completed_steps.insert(step_id.clone());
                            clear_per_attempt_retries(&mut st, &step);
                            let pass_edge = select_pass_edge(&step, &msg.res.eval_ctx).edge;
                            handle_pass_transition(
                                &mut st,
                                token_id,
                                &step,
                                pass_edge,
                                &msg.res.eval_ctx,
                            )
                            .await;
                        }
                        ExhaustedAction::Goto {
                            goto: next_goto,
                            retry_context,
                        } => {
                            if next_goto == "END" {
                                retire_token(&mut st, token_id);
                                recheck_waiting_joins(&mut st).await;
                            } else if !st.step_map.contains_key(&next_goto) {
                                retire_token(&mut st, token_id);
                                let r = format!("onExhausted target \"{next_goto}\" not found");
                                set_fatal(&mut st, "ABORT", &r, false);
                            } else {
                                apply_downstream_reset(&mut st, &next_goto, token_id).await;
                                if let Some(t) = st.active_tokens.get_mut(&token_id) {
                                    t.current_step_id = next_goto;
                                    t.retry_context = retry_context;
                                }
                                st.pending_launches.push(token_id);
                                recheck_waiting_joins(&mut st).await;
                            }
                        }
                        ExhaustedAction::Abort { reason, terminal } => {
                            retire_token(&mut st, token_id);
                            let term = terminal.unwrap_or_else(|| {
                                if is_terminal_state(ex_target) {
                                    ex_target.to_string()
                                } else {
                                    "ABORT".to_string()
                                }
                            });
                            let r = reason.unwrap_or_else(|| {
                                format!(
                                    "Retry budget exhausted ({}/{max_r}) -> {ex_target}",
                                    attempt - 1
                                )
                            });
                            st.hooks.on_terminal(&step, &term, &r).await;
                            set_fatal(&mut st, &term, &r, false);
                        }
                    }
                    continue;
                }
            }

            let Some(target_step) = st.step_map.get(&goto).cloned() else {
                retire_token(&mut st, token_id);
                let r = format!("on_fail target \"{goto}\" not found");
                set_fatal(&mut st, "ABORT", &r, false);
                continue;
            };

            st.retry_counts.insert(edge_key, attempt);
            let next_retry_ctx = st
                .hooks
                .on_retry(
                    &step,
                    &target_step,
                    &fail_edge,
                    attempt,
                    max_retries.unwrap_or(1),
                    &msg.res,
                )
                .await;

            apply_downstream_reset(&mut st, &goto, token_id).await;
            if let Some(t) = st.active_tokens.get_mut(&token_id) {
                t.current_step_id = goto;
                t.retry_context = Some(next_retry_ctx);
            }
            st.pending_launches.push(token_id);
            recheck_waiting_joins(&mut st).await;
        }
    }

    let completed_vec: Vec<String> = completed_steps.into_iter().collect();
    if let Some((term, reason, aborted)) = fatal_outcome {
        WorkflowGraphResult {
            ok: false,
            aborted,
            terminal: term,
            reason,
            completed_steps: completed_vec,
            retry_counts,
            step_run_counts,
        }
    } else {
        WorkflowGraphResult {
            ok: true,
            aborted: false,
            terminal: "END".to_string(),
            reason: String::new(),
            completed_steps: completed_vec,
            retry_counts,
            step_run_counts,
        }
    }
}
