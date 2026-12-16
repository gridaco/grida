//! GRIDA-SEC-004 — only visible conversation evidence crosses a chat boundary.
use super::*;
use agent_kit_core::messages::{MediaRef, Retention, ToolResult};
use agent_kit_core::{ArtifactId, ToolCallId};

fn message(role: Role, content: Vec<Content>) -> Message {
    Message {
        id: MessageId::new("saved-message").unwrap(),
        role,
        content,
        phase: None,
        provenance: Provenance {
            source: "native-client".into(),
            kind: ProvenanceKind::Supplied,
            fingerprint: None,
        },
    }
}

fn read(outputs: bool) -> Read {
    serde_json::from_value(json!({"threadId":"target","includeOutputs":outputs})).unwrap()
}

fn media() -> MediaRef {
    MediaRef {
        id: ArtifactId::new("saved-artifact").unwrap(),
        media_type: "image/png".into(),
        locator: "file:///private/fixture.png".into(),
        access_scope: BindingId::new("private-grant").unwrap(),
        retention: Retention::Retained,
    }
}

#[test]
fn activity_is_visible_but_output_and_media_are_deferred_and_never_transfer_a_grant() {
    let tool = message(
        Role::Tool,
        vec![
            Content::ToolResult(ToolResult {
                call: ToolCallId::new("inspect").unwrap(),
                status: OutcomeStatus::Succeeded,
                content: vec![
                    ResultContent::Text("Details.".into()),
                    ResultContent::Media(media()),
                ],
                structured: Some(json!({"result":"ok"})),
                truncated: false,
            }),
            Content::Reasoning("private deliberation".into()),
        ],
    );
    let row = project(&tool, None, false, &read(false)).unwrap();
    assert_eq!(
        row["activity"],
        json!([{"id":"inspect","status":"succeeded"}])
    );
    assert!(row.get("output").is_none());
    assert!(row.get("media").is_none());
    let row = project(&tool, None, false, &read(true)).unwrap();
    assert!(row["output"].as_str().unwrap().contains("Details."));
    assert_eq!(
        row["media"],
        json!([{"id":"saved-artifact","mediaType":"image/png"}])
    );
    assert!(!row.to_string().contains("private"));
    let image = message(Role::User, vec![Content::Media(media())]);
    let attachment = project(&image, None, false, &read(false)).unwrap();
    assert_eq!(attachment["media"], row["media"]);
    assert!(!attachment.to_string().contains("private"));
    let plain = message(Role::Tool, vec![Content::Text("result".into())]);
    assert!(project(&plain, None, false, &read(false)).is_none());
    assert_eq!(
        project(&plain, None, false, &read(true)).unwrap()["output"],
        "result"
    );
}

#[test]
fn hidden_reasoning_internal_context_and_private_review_stay_hidden_with_outputs_enabled() {
    let mut hidden = message(Role::Assistant, vec![Content::Reasoning("hidden".into())]);
    assert!(project(&hidden, None, false, &read(true)).is_none());
    hidden.content.push(Content::Text("answer".into()));
    let answer = project(&hidden, None, true, &read(true)).unwrap();
    assert_eq!(answer["text"], "answer");
    assert_eq!(answer["answer"], true);
    assert!(!answer.to_string().contains("hidden"));
    hidden.role = Role::System;
    assert!(project(&hidden, None, false, &read(true)).is_none());
    hidden.role = Role::User;
    hidden.provenance.source = "approval-review".into();
    assert!(project(&hidden, None, false, &read(true)).is_none());
    hidden.provenance.kind = ProvenanceKind::Observed;
    hidden.provenance.source = "observation".into();
    assert!(project(&hidden, None, false, &read(true)).is_none());
}

#[test]
fn large_escaped_output_preserves_the_answer_and_exact_continuation() {
    let position = Position {
        scope: Fingerprint::of(&"scope").unwrap(),
        view: SessionRevision(1),
        before: None,
        skip: 0,
        head: None,
        fragment: None,
    };
    let answer =
        json!({"id":"answer","turnId":"turn","role":"assistant","answer":true,"text":"Use amber."});
    let huge = json!({"id":"output","role":"tool","output":"\n\\\"💡".repeat(6000)});
    let meta = json!({"threadId":"target","ownerId":"owner","cwd":"/film"});
    let page = finish_page(
        meta.clone(),
        vec![
            (answer.clone(), "turn", position.clone()),
            (
                huge.clone(),
                "item",
                Position {
                    skip: 1,
                    ..position.clone()
                },
            ),
        ],
        None,
    )
    .unwrap();
    assert!(size(&page) <= OUTPUT_BYTES);
    assert_eq!(page["items"], json!([answer]));
    assert_eq!(page["truncated"], true);
    let continuation: Position = unpack("item", page["itemCursor"].as_str().unwrap()).unwrap();
    assert_eq!(continuation.skip, 1);
    let mut combined = String::new();
    let mut at = continuation;
    loop {
        let mut item = huge.clone();
        let more = slice_item(
            &mut item,
            &at,
            &MessageId::new("output").unwrap(),
            &read(true),
        )
        .unwrap();
        let page = finish_page(
            meta.clone(),
            vec![(item, "item", at)],
            more.map(|p| ("item", p)),
        )
        .unwrap();
        assert!(size(&page) <= OUTPUT_BYTES);
        let part = &page["items"][0];
        assert_eq!(
            part["offsetBytes"].as_u64().unwrap_or_default() as usize,
            combined.len()
        );
        let fragment = part["output"].as_str().unwrap();
        assert!(!fragment.is_empty());
        assert!(fragment.chars().count() <= 2_000);
        combined.push_str(fragment);
        let Some(token) = page["itemCursor"].as_str() else {
            break;
        };
        assert_eq!(part["truncated"], true);
        at = unpack("item", token).unwrap();
        assert!(combined.len() <= huge["output"].as_str().unwrap().len());
    }
    assert_eq!(combined, huge["output"].as_str().unwrap());
}
