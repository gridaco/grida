use super::*;
use crate::approvals::Fixture;

const ANSWER: &str = "_co.grida/session/answer-approval";
const ORGANIZE: &str = "_co.grida/session/organize";

async fn metadata(client: &mut Client, cwd: &Path, target: &str) -> Value {
    query(
        client,
        cwd,
        json!({"action":"read","threadId":target,"metadataOnly":true,"includeCatalogRevision":true}),
    )
    .await
}

async fn lifecycle_client(state: &Path, endpoint: &str, cwd: &Path) -> Client {
    connect_with_lifecycle(
        Client::from_child(spawn_serve(state, endpoint)),
        &[cwd.to_owned()],
        false,
        true,
    )
    .await
}

fn auto_fixture() -> Fixture {
    let fixture = Fixture::new(false);
    let mut profile: Value =
        serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
    profile["allowApproveForMe"] = json!(true);
    profile["initialPermissionMode"] = json!("approve_for_me");
    std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
    fixture
}

async fn client_with_profile(fixture: &Fixture, endpoint: &str) -> Client {
    let child = fixture
        .process(endpoint, "serve")
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    connect_with_lifecycle(
        Client::from_child(child),
        std::slice::from_ref(&fixture.primary),
        false,
        true,
    )
    .await
}

async fn decision(
    client: &mut Client,
    caller: &str,
    turn: &Value,
    pending: &Value,
    decision: &str,
) -> Value {
    let view = snapshot(client, caller).await;
    json!({"sessionId":caller,"turnId":turn,"waitId":pending["approvals"][0]["waitId"],
        "requestId":format!("lifecycle-approval-{}",turn.as_str().unwrap()),
        "expectedSessionRevision":view["sessionRevision"],
        "expectedControlRevision":pending["controlRevision"],"decision":decision})
}

#[tokio::test]
async fn automatic_review_receives_the_reversible_action_and_preserves_the_idle_condition() {
    let fixture = auto_fixture();
    let (archive, args) = action("archive_thread");
    let mut endpoint = Endpoint::start(vec![
        archive,
        Reply::Finished(r#"{"outcome":"allow"}"#),
        Reply::Finished("Archived."),
    ])
    .await;
    let cwd = &fixture.primary;
    let mut client = client_with_profile(&fixture, &endpoint.url).await;
    let caller = new_chat(&mut client, cwd).await;
    let target = new_chat(&mut client, cwd).await;
    let row = metadata(&mut client, cwd, &target).await;
    call(&mut client, ORGANIZE, json!({"sessionId":target,"revision":row["catalogRevision"],"title":"Lighting study","archived":false})).await;
    args.set(json!({"threadId":target,"ifIdle":true})).unwrap();
    let prompt = "Archive Lighting study only if it is idle.";
    submit(&mut client, &caller, "conditional", prompt).await;
    endpoint.request().await;
    let review = endpoint.request().await;
    assert!(
        review["tools"].as_array().is_none_or(Vec::is_empty),
        "{review}"
    );
    let input = review["messages"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|m| m["role"] == "user")
        .unwrap();
    let evidence: Value = serde_json::from_str(input["content"].as_str().unwrap()).unwrap();
    assert_eq!(
        crate::approvals::review_originating_exchange(&evidence)["user"],
        prompt
    );
    assert_eq!(evidence["action"]["kind"], "saved_chat_lifecycle");
    assert_eq!(evidence["action"]["title"], "Lighting study");
    assert_eq!(evidence["action"]["thread_id"], target);
    assert_eq!(evidence["action"]["if_idle"], true);
    assert_eq!(structured(&endpoint.request().await)["status"], "archived");
    settled(&mut client, &caller).await;
    assert_eq!(metadata(&mut client, cwd, &target).await["archived"], true);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn model_organizes_a_saved_chat_without_opening_it_or_starting_work() {
    let root = TempDir::new().unwrap();
    let state = root.path().join("state");
    let cwd = root.path().canonicalize().unwrap();
    let (rename, rename_args) = action("set_thread_title");
    let (archive, archive_args) = action("archive_thread");
    let (restore, restore_args) = action("unarchive_thread");
    let mut endpoint = Endpoint::start(vec![
        rename,
        Reply::Finished("Renamed."),
        archive,
        Reply::Finished("Archived."),
        restore,
        Reply::Finished("Restored."),
    ])
    .await;
    let mut client = lifecycle_client(&state, &endpoint.url, &cwd).await;
    let caller = new_chat(&mut client, &cwd).await;
    let target = new_chat(&mut client, &cwd).await;
    client.close().await;
    let mut client = lifecycle_client(&state, &endpoint.url, &cwd).await;
    load(&mut client, &cwd, &caller).await;
    for (index, (arguments, fields, prompt, kind, status)) in [
        (
            rename_args,
            json!({"title":"Lighting study"}),
            "Rename the selected chat to Lighting study.",
            "rename",
            "renamed",
        ),
        (
            archive_args,
            json!({"ifIdle":true}),
            "Archive Lighting study if it is idle.",
            "archive",
            "archived",
        ),
        (
            restore_args,
            json!({}),
            "Restore Lighting study.",
            "restore",
            "restored",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let before = metadata(&mut client, &cwd, &target).await;
        let mut input = fields;
        input["threadId"] = json!(target);
        input["ownerId"] = before["ownerId"].clone();
        input["catalogRevision"] = before["catalogRevision"].clone();
        arguments.set(input).unwrap();
        let submitted = submit(&mut client, &caller, &format!("intent-{index}"), prompt).await;
        let request = endpoint.request().await;
        for tool in [
            "set_thread_title",
            "archive_thread",
            "unarchive_thread",
            "fork_thread",
            "delete_thread",
        ] {
            assert!(request["tools"].to_string().contains(tool));
        }
        let pending = pending_delivery(&mut client, &caller, &submitted["turnId"]).await;
        assert_eq!(
            pending["approvals"][0]["request"]["effect"]["thread_id"],
            target
        );
        assert_eq!(
            pending["approvals"][0]["request"]["effect"]["action"]["kind"],
            kind
        );
        let approve = decision(
            &mut client,
            &caller,
            &submitted["turnId"],
            &pending,
            "approve_once",
        )
        .await;
        call(&mut client, ANSWER, approve).await;
        let result = structured(&endpoint.request().await);
        assert_eq!(result["status"], status, "{result}");
        assert_eq!(result["url"], format!("grida://threads/{target}"));
        settled(&mut client, &caller).await;
        let after = metadata(&mut client, &cwd, &target).await;
        assert_eq!(after["archived"], kind == "archive");
        assert_eq!(after["title"], "Lighting study");
        assert_eq!(after["lastMessageAtMs"], Value::Null);
    }
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn self_retirement_is_refused_before_approval() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let (archive, archive_args) = action("archive_thread");
    let (delete, delete_args) = action("delete_thread");
    let mut endpoint = Endpoint::start(vec![
        archive,
        Reply::Finished("Still here."),
        delete,
        Reply::Finished("Still here."),
    ])
    .await;
    let mut client = lifecycle_client(&cwd.join("state"), &endpoint.url, &cwd).await;
    let caller = new_chat(&mut client, &cwd).await;
    archive_args
        .set(json!({"threadId":caller,"ifIdle":false}))
        .unwrap();
    delete_args.set(json!({"threadId":caller})).unwrap();
    for (index, error) in ["chat_archive_self", "chat_delete_self"]
        .into_iter()
        .enumerate()
    {
        submit(
            &mut client,
            &caller,
            &format!("reject-{index}"),
            "Perform the selected lifecycle action.",
        )
        .await;
        endpoint.request().await;
        let response = endpoint.request().await;
        assert!(
            results(&response)
                .last()
                .unwrap()
                .to_string()
                .contains(error),
            "{response}"
        );
        settled(&mut client, &caller).await;
    }
    assert_eq!(
        metadata(&mut client, &cwd, &caller).await["archived"],
        false
    );
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn model_actions_refuse_a_busy_delete_and_a_target_from_a_different_scope() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let foreign = TempDir::new().unwrap();
    let foreign = foreign.path().canonicalize().unwrap();
    let (release, hold) = tokio::sync::oneshot::channel();
    let (delete, delete_args) = action("delete_thread");
    let (rename, rename_args) = action("set_thread_title");
    let mut endpoint = Endpoint::start(vec![
        Reply::After(hold, Box::new(Reply::Finished("Original work completed."))),
        delete,
        Reply::Finished("Busy."),
        rename,
        Reply::Finished("Unavailable."),
    ])
    .await;
    let mut client = connect_with_lifecycle(
        Client::from_child(spawn_serve(&cwd.join("state"), &endpoint.url)),
        &[cwd.clone(), foreign.clone()],
        false,
        true,
    )
    .await;
    let caller = new_chat(&mut client, &cwd).await;
    let active = new_chat(&mut client, &cwd).await;
    let other = new_chat(&mut client, &foreign).await;
    submit(
        &mut client,
        &active,
        "running",
        "Continue this independent work.",
    )
    .await;
    endpoint.request().await;
    delete_args.set(json!({"threadId":active})).unwrap();
    rename_args
        .set(json!({"cwd":cwd,"threadId":other,"title":"Wrong workspace"}))
        .unwrap();
    for (index, error) in [
        "session_deletion_requires_idle",
        "session_catalog_scope_mismatch",
    ]
    .into_iter()
    .enumerate()
    {
        submit(
            &mut client,
            &caller,
            &format!("reject-{index}"),
            "Perform the selected lifecycle action.",
        )
        .await;
        endpoint.request().await;
        let response = endpoint.request().await;
        assert!(
            results(&response)
                .last()
                .unwrap()
                .to_string()
                .contains(error),
            "{response}"
        );
        settled(&mut client, &caller).await;
    }
    assert_eq!(
        metadata(&mut client, &foreign, &other).await["title"],
        Value::Null
    );
    release.send(()).unwrap();
    settled(&mut client, &active).await;
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn agent_fork_omits_the_running_source_turn_and_starts_no_work() {
    let root = TempDir::new().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let state = cwd.join("state");
    let (release, hold) = tokio::sync::oneshot::channel();
    let (fork, fork_args) = action("fork_thread");
    let mut endpoint = Endpoint::start(vec![
        Reply::Finished("Completed history."),
        Reply::After(hold, Box::new(Reply::Finished("Unfinished until later."))),
        fork,
        Reply::Finished("Forked."),
    ])
    .await;
    let mut client = lifecycle_client(&state, &endpoint.url, &cwd).await;
    let caller = new_chat(&mut client, &cwd).await;
    let source = new_chat(&mut client, &cwd).await;
    submit(&mut client, &source, "history", "First turn.").await;
    endpoint.request().await;
    settled(&mut client, &source).await;
    let running = submit(&mut client, &source, "active", "Exclude this active turn.").await;
    endpoint.request().await;
    let row = metadata(&mut client, &cwd, &source).await;
    fork_args.set(json!({"threadId":source,"ownerId":row["ownerId"],"catalogRevision":row["catalogRevision"]})).unwrap();
    let submitted = submit(
        &mut client,
        &caller,
        "fork",
        "Fork the selected chat without its current turn.",
    )
    .await;
    endpoint.request().await;
    let turn = &submitted["turnId"];
    let pending = pending_delivery(&mut client, &caller, turn).await;
    let approve = decision(&mut client, &caller, turn, &pending, "approve_once").await;
    call(&mut client, ANSWER, approve).await;
    let result = structured(&endpoint.request().await);
    assert_eq!(result["status"], "forked", "{result}");
    assert_eq!(result["sourceThreadId"], source);
    let forked = result["threadId"].as_str().unwrap();
    assert_ne!(forked, source);
    assert_eq!(
        snapshot(&mut client, &source).await["current"]["turnId"],
        running["turnId"]
    );
    let archived_read = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":forked}),
    )
    .await;
    assert!(
        archived_read.to_string().contains("Completed history."),
        "{archived_read}"
    );
    assert!(
        !archived_read
            .to_string()
            .contains("Exclude this active turn."),
        "{archived_read}"
    );
    assert_eq!(archived_read["status"], "idle");
    settled(&mut client, &caller).await;
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    release.send(()).unwrap();
    settled(&mut client, &source).await;
    client.close().await;
    let mut client = lifecycle_client(&state, &endpoint.url, &cwd).await;
    let reopened = query(
        &mut client,
        &cwd,
        json!({"action":"read","threadId":forked}),
    )
    .await;
    assert_eq!(reopened, archived_read);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
async fn deletion_in_auto_requires_human_confirmation_and_never_retargets_a_stale_or_declined_request()
 {
    let fixture = auto_fixture();
    let (decline, decline_args) = action("delete_thread");
    let (repeat_declined, repeat_args) = action("delete_thread");
    let (stale, stale_args) = action("delete_thread");
    let (delete, delete_args) = action("delete_thread");
    let (delete_active, delete_active_args) = action("delete_thread");
    let mut endpoint = Endpoint::start(vec![
        decline,
        repeat_declined,
        Reply::Finished("Cancelled."),
        stale,
        Reply::Finished("The target changed."),
        delete,
        Reply::Finished("Deleted."),
        delete_active,
        Reply::Finished("Deleted another duplicate."),
    ])
    .await;
    let cwd = &fixture.primary;
    let mut client = client_with_profile(&fixture, &endpoint.url).await;
    let caller = new_chat(&mut client, cwd).await;
    let target = new_chat(&mut client, cwd).await;
    let active = new_chat(&mut client, cwd).await;
    let first = metadata(&mut client, cwd, &target).await;
    let first_revision = first["catalogRevision"].clone();
    call(
        &mut client,
        ORGANIZE,
        json!({"sessionId":target,"revision":first_revision,"title":"Duplicate","archived":true}),
    )
    .await;
    let authored = cwd.join("authored.txt");
    std::fs::write(&authored, "Keep me.").unwrap();
    for (index, (target, args)) in [
        (&target, decline_args),
        (&target, stale_args),
        (&target, delete_args),
        (&active, delete_active_args),
    ]
    .into_iter()
    .enumerate()
    {
        let row = metadata(&mut client, cwd, target).await;
        assert_eq!(row["archived"], index < 3);
        let proposed = json!({"threadId":target,"ownerId":row["ownerId"],"catalogRevision":row["catalogRevision"]});
        if index == 0 {
            repeat_args.set(proposed.clone()).unwrap();
        }
        args.set(proposed).unwrap();
        let submitted = submit(
            &mut client,
            &caller,
            &format!("delete-{index}"),
            "Permanently delete the selected duplicate chat.",
        )
        .await;
        let turn = &submitted["turnId"];
        endpoint.request().await;
        let pending = pending_delivery(&mut client, &caller, turn).await;
        let approval = &pending["approvals"][0];
        assert_ne!(approval["reviewing"], true, "{pending}");
        let effect = &approval["request"]["effect"];
        assert_eq!(effect["kind"], "saved_chat_lifecycle");
        assert_eq!(effect["thread_id"], target.as_str());
        assert_eq!(effect["title"], row["title"]);
        assert_eq!(effect["catalog_revision"], row["catalogRevision"]);
        assert_eq!(effect["action"]["kind"], "delete");
        assert_eq!(effect["action"]["owned_children"], 0);
        assert!(effect["action"]["session_revision"].is_number());
        assert!(effect["action"]["owned_children_basis"].is_string());
        quiet_for(&mut endpoint, Duration::from_millis(100)).await;
        if index == 1 {
            call(&mut client, ORGANIZE, json!({"sessionId":target,"revision":row["catalogRevision"],"title":"New duplicate title","archived":true})).await;
        }
        let answer = decision(
            &mut client,
            &caller,
            turn,
            &pending,
            if index == 0 {
                "decline"
            } else {
                "approve_once"
            },
        )
        .await;
        let receipt = call(&mut client, ANSWER, answer.clone()).await;
        let response = endpoint.request().await;
        match index {
            0 => {
                assert!(
                    results(&response)
                        .last()
                        .unwrap()
                        .to_string()
                        .contains("permission_declined")
                );
                let repeated = endpoint.request().await;
                assert!(
                    results(&repeated)
                        .last()
                        .unwrap()
                        .to_string()
                        .contains("permission_declined")
                );
            }
            1 => assert!(
                results(&response)
                    .last()
                    .unwrap()
                    .to_string()
                    .contains("session_catalog_revision_changed")
            ),
            _ => assert_eq!(structured(&response)["status"], "deleted"),
        }
        settled(&mut client, &caller).await;
        assert_eq!(call(&mut client, ANSWER, answer).await, receipt);
        assert_eq!(std::fs::read_to_string(&authored).unwrap(), "Keep me.");
    }
    for id in [&target, &active] {
        assert!(
            client
                .request(
                    QUERY,
                    json!({"cwd":cwd,"query":{"action":"read","threadId":id}})
                )
                .await
                .get("error")
                .is_some()
        );
    }
    assert_eq!(metadata(&mut client, cwd, &caller).await["archived"], false);
    client.close().await;
    endpoint.done().await;
}

#[tokio::test]
#[ignore = "requires the native permission profile helper identity"]
async fn full_access_still_requires_the_exact_deletion_approval() {
    let fixture = crate::full_access::fixture(true);
    let mut profile: Value =
        serde_json::from_slice(&std::fs::read(&fixture.profile).unwrap()).unwrap();
    profile["initialPermissionMode"] = json!("full_access");
    std::fs::write(&fixture.profile, serde_json::to_vec(&profile).unwrap()).unwrap();
    let (delete, args) = action("delete_thread");
    let mut endpoint = Endpoint::start(vec![delete, Reply::Finished("Deleted.")]).await;
    let cwd = &fixture.primary;
    let mut client = client_with_profile(&fixture, &endpoint.url).await;
    let caller = new_chat(&mut client, cwd).await;
    let target = new_chat(&mut client, cwd).await;
    args.set(json!({"threadId":target})).unwrap();
    let submitted = submit(
        &mut client,
        &caller,
        "delete",
        "Permanently delete the selected duplicate chat.",
    )
    .await;
    endpoint.request().await;
    let turn = &submitted["turnId"];
    let pending = pending_delivery(&mut client, &caller, turn).await;
    assert_ne!(pending["approvals"][0]["reviewing"], true);
    assert_eq!(
        pending["approvals"][0]["request"]["effect"]["thread_id"],
        target
    );
    quiet_for(&mut endpoint, Duration::from_millis(100)).await;
    assert_eq!(
        metadata(&mut client, cwd, &target).await["threadId"],
        target
    );
    let approve = decision(&mut client, &caller, turn, &pending, "approve_once").await;
    call(&mut client, ANSWER, approve).await;
    assert_eq!(structured(&endpoint.request().await)["status"], "deleted");
    settled(&mut client, &caller).await;
    client.close().await;
    endpoint.done().await;
}
