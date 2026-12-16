//! GRIDA-SEC-004 — passive observations use Runtime's separate wait capacity.
//! A wake hint schedules a reread. Observers acquire no control of the target.
use super::*;
use agent_kit_core::tools::InvocationContext;
use futures_util::{StreamExt, stream::FuturesUnordered};
use tokio::time::Instant;

const REFRESH: Duration = Duration::from_secs(1);
const COLLECTION: Duration = Duration::from_secs(2);

impl Access {
    pub(super) async fn wait(
        &self,
        operation: &OperationId,
        wait: Wait,
        context: &InvocationContext,
    ) -> Result<Value> {
        let duration = Duration::from_millis(wait.timeout_ms.unwrap_or(MAX_WAIT_MS));
        let start = Instant::now();
        let end = Instant::from_std(crate::waiting::until(
            start.into_std(),
            duration,
            context.deadline,
        ));
        let snapshot = duration.is_zero();
        let mut seen = BTreeSet::new();
        let mut targets = Vec::new();
        for target in wait.targets {
            let cwd = target
                .cwd
                .clone()
                .unwrap_or_else(|| self.workspace.cwd.clone());
            if (cwd == self.workspace.cwd && target.thread_id == self.binding.session)
                || !seen.insert((cwd.clone(), target.thread_id.clone()))
            {
                return Err(problem(ErrorKind::InvalidInput, "duplicate_or_self_chat"));
            }
            targets.push((cwd, target));
        }
        let mut observations = BTreeMap::new();
        let mut errors = BTreeMap::new();
        let mut wake = None;
        let mut reason = "timeout";
        'observe: loop {
            // A successful lookup in a previous round cannot vouch for a
            // sibling whose registration was revoked while we were waiting.
            observations.clear();
            errors.clear();
            // Register before the first read so a settlement during collection
            // cannot be missed. The timer also covers a lost or remote hint.
            let changed = self.host.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            // Another tool in this very step may have opened a human
            // decision. It must be able to suspend the caller immediately.
            let caller = self.require_caller().await?;
            if catalog::needs_user_input(&caller.pending_request_schemas, Some(caller.disposition))
            {
                reason = "cancelled";
                break;
            }
            let mut reads = FuturesUnordered::new();
            for (index, (cwd, target)) in targets.iter().enumerate() {
                reads.push(async move {
                    let result = match self.resolve(Some(cwd)) {
                        Err(error) => Err(error),
                        Ok(_) => {
                            self.route(
                                operation,
                                cwd.clone(),
                                RouteRequest::Query {
                                    query: Query::Status(target.clone()),
                                },
                                context,
                            )
                            .await
                        }
                    };
                    (index, result)
                });
            }
            // A zero-duration request still performs one bounded collection.
            let collect_until = if snapshot { start + COLLECTION } else { end };
            while !reads.is_empty() {
                let (index, result) = tokio::select! {
                    biased;
                    _=context.cancellation.cancelled()=>{reason="cancelled";break 'observe;},
                    _=context.input_activity.cancelled()=>{reason="input";break 'observe;},
                    value=reads.next()=>value.expect("nonempty observation set"),
                    _=tokio::time::sleep_until(collect_until)=>break 'observe,
                };
                let (cwd, target) = &targets[index];
                match result {
                    Ok(mut value)
                        if value["threadId"] == json!(target.thread_id)
                            && value["cwd"] == json!(cwd)
                            && value["cursor"].is_string()
                            && target
                                .owner_id
                                .as_ref()
                                .is_none_or(|o| value["ownerId"] == json!(o)) =>
                    {
                        errors.remove(&index);
                        // A status query includes the latest activity even for
                        // a matching cursor. A wait reports only new activity,
                        // regardless of which owner answered the query.
                        if value["changed"] == false
                            && let Some(row) = value.as_object_mut()
                        {
                            row.remove("lastAssistantMessage");
                            row.remove("lastTool");
                            row.remove("truncated");
                        }
                        if wake.is_none()
                            && let Some(cause) = value["wakeReason"].as_str()
                        {
                            reason = "observed";
                            wake = Some(
                                json!({"reason":cause,"threadId":target.thread_id,"ownerId":value["ownerId"],"turnId":value["turnId"]}),
                            );
                        }
                        if value["stale"] == true && wake.is_none() {
                            reason = "stale";
                        }
                        value["targetIndex"] = json!(index);
                        observations.insert(index, value);
                        if !snapshot && (wake.is_some() || reason == "stale") {
                            break 'observe;
                        }
                    }
                    error => {
                        observations.remove(&index);
                        let code = error
                            .err()
                            .map_or_else(|| "chat_scope_unavailable".into(), |e| e.code);
                        errors.insert(
                            index,
                            json!({"targetIndex":index,"threadId":target.thread_id,"cwd":cwd,"error":code}),
                        );
                    }
                }
            }
            if errors.len() == targets.len() {
                reason = "failed";
                break;
            }
            // Desktop's concurrent wait is settled once every successful
            // observation is an already seen terminal turn. The terminal
            // client instead waits for a new event or its deadline.
            if self.supervisor().is_some() && observations.values().all(unchanged_terminal) {
                reason = "observed";
                break;
            }
            if snapshot || Instant::now() >= end {
                break;
            }
            tokio::select! {
                biased;
                _=context.cancellation.cancelled()=>{reason="cancelled";break;},
                _=context.input_activity.cancelled()=>{reason="input";break;},
                _=tokio::time::sleep_until(end)=>break,
                _=&mut changed=>{},
                _=tokio::time::sleep(REFRESH)=>{},
            }
        }
        if matches!(reason, "cancelled" | "input") {
            observations.clear();
            wake = None;
        } else {
            self.require_caller().await?;
        }
        let unobserved: Vec<_> = targets
            .iter()
            .enumerate()
            .filter(|(i, _)| !observations.contains_key(i) && !errors.contains_key(i))
            .map(
                |(i, (cwd, target))| json!({"targetIndex":i,"threadId":target.thread_id,"cwd":cwd}),
            )
            .collect();
        let mut reply = json!({"status":reason,"timedOut":reason=="timeout","wake":wake,
            "observations":observations.into_values().collect::<Vec<_>>(),
            "errors":errors.into_values().collect::<Vec<_>>(),"unobserved":unobserved});
        fit(&mut reply)?;
        Ok(reply)
    }
}

fn unchanged_terminal(row: &Value) -> bool {
    row["changed"] == false
        && row["turnId"].is_string()
        && row["stale"] != true
        && row["cursorReset"] != true
        && row["inputMatched"] != false
        && matches!(
            row["status"].as_str(),
            Some("completed" | "failed" | "stopped" | "uncertain")
        )
}

fn fit(reply: &mut Value) -> Result<()> {
    // The request can be much larger than the reply. A long directory
    // repeated for every row can exhaust the budget even with empty answers.
    // Keep the index into the request, the verified identities and cursors.
    let bytes = reader::size(reply);
    if bytes <= OUTPUT_BYTES {
        return Ok(());
    }
    let rows = reply["observations"].as_array().ok_or_else(too_large)?;
    let optional: usize = rows
        .iter()
        .flat_map(|row| ["lastAssistantMessage", "lastTool"].map(|key| row.get(key)))
        .flatten()
        .map(reader::size)
        .sum();
    // Allow for a truncation marker on each answer and on the result.
    if bytes - optional + (rows.len() + 1) * 24 > OUTPUT_BYTES {
        compact_targets(reply)?;
    }
    while reader::size(reply) > OUTPUT_BYTES {
        reply["truncated"] = json!(true);
        let excess = reader::size(reply) - OUTPUT_BYTES;
        let rows = reply["observations"].as_array_mut().ok_or_else(too_large)?;
        let mut reduced = false;
        for key in ["lastAssistantMessage", "lastTool"] {
            if let Some(row) = rows
                .iter_mut()
                .filter(|row| !row[key].is_null() && row[key] != "")
                .max_by_key(|row| reader::size(&row[key]))
            {
                if key == "lastTool" {
                    row.as_object_mut().unwrap().remove(key);
                    row["truncated"] = json!(true);
                    reduced = true;
                } else {
                    reduced = reader::shrink(row, key, excess);
                }
                if reduced {
                    break;
                }
            }
        }
        if !reduced {
            // Independent, very long folders may still not all fit. Keep
            // the waking owner's link in preference to other display paths.
            let winner = reply["wake"]["ownerId"].as_str();
            let paths = reply["workspaces"].as_object().ok_or_else(too_large)?;
            let key = paths
                .iter()
                .max_by_key(|(owner, path)| (Some(owner.as_str()) != winner, reader::size(path)))
                .map(|(owner, _)| owner.clone())
                .ok_or_else(too_large)?;
            reply["workspaces"].as_object_mut().unwrap().remove(&key);
        }
    }
    Ok(())
}

fn compact_targets(reply: &mut Value) -> Result<()> {
    let mut paths = BTreeMap::new();
    for bucket in ["observations", "errors", "unobserved"] {
        let Some(rows) = reply.get_mut(bucket) else {
            continue;
        };
        for value in rows.as_array_mut().ok_or_else(too_large)? {
            let row = value.as_object_mut().ok_or_else(too_large)?;
            row.remove("inputId");
            let cwd = row.remove("cwd");
            // Never use the caller's proposed owner for a link.
            if bucket == "observations"
                && let Some(owner) = row.get("ownerId").and_then(Value::as_str)
                && let Some(cwd) = cwd
            {
                paths.insert(owner.to_owned(), cwd);
            }
        }
    }
    reply["workspaces"] = json!(paths);
    reply["truncated"] = json!(true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_completed_turn_only_settles_the_observation_when_the_cursor_and_input_still_match() {
        let mut row = json!({
            "turnId":"turn", "changed":false, "status":"completed", "inputMatched":true
        });
        for status in ["completed", "failed", "stopped", "uncertain"] {
            row["status"] = json!(status);
            assert!(unchanged_terminal(&row), "{status}");
        }
        for (field, value) in [
            ("changed", json!(true)),
            ("cursorReset", json!(true)),
            ("stale", json!(true)),
            ("inputMatched", json!(false)),
            ("turnId", Value::Null),
            ("status", json!("queued")),
            ("status", json!("running")),
            ("status", json!("paused")),
            ("status", json!("needsAnswer")),
            ("status", json!("needsApproval")),
            ("status", json!("interrupted")),
        ] {
            let mut current = row.clone();
            current[field] = value;
            assert!(!unchanged_terminal(&current), "{current}");
        }
    }

    #[test]
    fn very_long_distinct_paths_yield_to_the_wake_and_the_requested_target_order() {
        let rows: Vec<_> = (0..6)
            .map(|i| {
                json!({
                    "targetIndex":i, "threadId":"same-id", "ownerId":format!("owner{i}"),
                    "cwd":format!("/{i}/{}", "x".repeat(3200)), "cursor":format!("cursor{i}")
                })
            })
            .collect();
        let other = format!("/{}", "y".repeat(3200));
        let mut reply = json!({
            "observations":rows,
            "errors":[{"targetIndex":6,"threadId":"same-id","cwd":other,"error":"unavailable"}],
            "unobserved":[{"targetIndex":7,"threadId":"same-id","cwd":other}],
            "wake":{"ownerId":"owner4","threadId":"same-id","reason":"actionableStatus"}
        });
        fit(&mut reply).unwrap();
        assert!(reader::size(&reply) <= OUTPUT_BYTES);
        assert_eq!(reply["truncated"], true);
        assert_eq!(reply["wake"]["ownerId"], "owner4");
        assert_eq!(reply["workspaces"]["owner4"], rows[4]["cwd"]);
        for (i, row) in rows.iter().enumerate() {
            let received = &reply["observations"][i];
            assert_eq!(received["cursor"], row["cursor"]);
            assert_eq!(received["ownerId"], row["ownerId"]);
            assert_eq!(received["targetIndex"], i);
        }
        assert_eq!(reply["errors"][0]["targetIndex"], 6);
        assert_eq!(reply["unobserved"][0]["targetIndex"], 7);
    }

    #[test]
    fn escaped_answers_yield_to_all_eight_identities_and_cursors() {
        let results: Vec<_> = (0..8)
            .map(|i| {
                json!({"threadId":format!("target{i}"),"ownerId":"a".repeat(64),"cwd":"/work",
            "cursor":"b".repeat(200),"position":55,"lastAssistantMessage":"\n🔧\\\"".repeat(1000)})
            })
            .collect();
        let mut reply =
            json!({"observations":results,"wake":{"threadId":"target3","reason":"turnCompleted"}});
        fit(&mut reply).unwrap();
        assert!(reader::size(&reply) <= 8000);
        assert_eq!(reply["wake"]["threadId"], "target3");
        for i in 0..8 {
            assert_eq!(reply["observations"][i]["threadId"], format!("target{i}"));
            assert_eq!(reply["observations"][i]["cursor"], "b".repeat(200));
            assert_eq!(reply["observations"][i]["truncated"], true);
        }
    }
}
