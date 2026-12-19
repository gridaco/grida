use super::*;

fn open_host(state: &Path) -> Host {
    Host::open(
        state,
        Some(ProviderOptions {
            endpoint: "http://127.0.0.1:9/v1".into(),
            model: ModelId::new("never-dispatched").unwrap(),
            max_output_tokens: 128,
            credential_env: None,
            protocol: ProviderProtocol::OpenAiCompatible,
            credential_home: None,
            compatible_output_limit_field: None,
            llama_cpp_input_count: false,
            reasoning: Default::default(),
        }),
    )
    .unwrap()
    .with_subagents()
}

async fn create_children(host: &Host, parent: &SessionId, count: usize) -> Vec<SessionId> {
    let mut children = Vec::new();
    for index in 0..count {
        children.push(
            host.create_subagent(
                parent.clone(),
                ChangeId::new(format!("create-{index}")).unwrap(),
                format!("Child {index}"),
                1,
            )
            .await
            .unwrap(),
        );
    }
    children
}

#[tokio::test]
async fn archive_and_restore_large_family_with_exact_receipts() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let state = cwd.join("state");
    let host = open_host(&state);
    let parent = host.new_session(cwd.clone()).await.unwrap();
    let children = create_children(&host, &parent, 130).await;
    let independent = host.new_session(cwd.clone()).await.unwrap();

    let too_many = host
        .preview_saved_chat_deletion(parent.clone(), cwd.clone())
        .await
        .err()
        .unwrap();
    assert_eq!(too_many.code, "session_deletion_dependency_limit");

    let previously_archived = &children[0];
    host.store
        .replace_catalog_entry(CatalogEntry {
            session: previously_archived.clone(),
            bucket: ARCHIVED,
            label: None,
            revision: 0,
        })
        .await
        .unwrap();
    let mut sorted = children.clone();
    sorted.sort_unstable();
    let all = std::iter::once(parent.clone())
        .chain(sorted)
        .collect::<Vec<_>>();
    let request = ChangeId::new("archive").unwrap();
    let archived = host
        .organize_saved_chat_identified(
            cwd.clone(),
            parent.clone(),
            0,
            SavedChatOrganization::Archive,
            request.clone(),
        )
        .await
        .unwrap();
    assert!(archived.failed.is_empty());
    assert_eq!(
        archived.changed,
        all.iter()
            .filter(|&id| id != previously_archived)
            .cloned()
            .collect::<Vec<_>>()
    );
    for id in &all {
        assert!(is_archived(
            &host.store.catalog_entry(id.clone()).await.unwrap()
        ));
    }
    let restored = host
        .organize_saved_chat_identified(
            cwd.clone(),
            parent.clone(),
            archived.record.entry.revision,
            SavedChatOrganization::Restore,
            ChangeId::new("restore").unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(restored.changed, all);
    assert!(restored.failed.is_empty());
    host.shutdown().await.unwrap();
    drop(host);

    let host = open_host(&state);
    let replay = host
        .organize_saved_chat_identified(
            cwd.clone(),
            parent.clone(),
            0,
            SavedChatOrganization::Archive,
            request,
        )
        .await
        .unwrap();
    assert_eq!(replay.record.entry, archived.record.entry);
    assert_eq!(replay.changed, archived.changed);
    assert!(replay.failed.is_empty());

    // The last created child falls beyond the first catalog page. Its
    // accepted input must block a fresh idle-only archive for the family.
    let queued_child = children.last().unwrap();
    let input = Submission {
        id: ChangeId::new("already-admitted").unwrap(),
        payload: encode(
            "grida.agent.subagent.message",
            1,
            &serde_json::json!({"parent": parent, "text": "Fixture"}),
        )
        .unwrap(),
    };
    host.store
        .submit(queued_child.clone(), input.clone())
        .await
        .unwrap();
    let busy = host
        .organize_saved_chat(
            cwd,
            parent,
            restored.record.entry.revision,
            SavedChatOrganization::ArchiveIfIdle,
        )
        .await
        .err()
        .unwrap();
    assert_eq!(busy.code, "session_archive_requires_idle");
    assert_eq!(
        host.store
            .inspect(queued_child.clone())
            .await
            .unwrap()
            .queued[0]
            .input,
        input
    );
    for id in all.into_iter().chain([independent]) {
        assert!(!is_archived(&host.store.catalog_entry(id).await.unwrap()));
    }
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn archive_refuses_a_family_too_large_for_its_receipt() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().canonicalize().unwrap();
    let host = open_host(&cwd.join("state"));
    let parent = host.new_session(cwd.clone()).await.unwrap();
    let children = create_children(&host, &parent, 1024).await;
    let request = ChangeId::new("archive-too-large").unwrap();
    let refused = host
        .organize_saved_chat_identified(
            cwd.clone(),
            parent.clone(),
            0,
            SavedChatOrganization::Archive,
            request.clone(),
        )
        .await
        .err()
        .unwrap();
    assert_eq!(refused.code, "session_organization_family_limit");
    for id in std::iter::once(parent.clone()).chain(children) {
        let entry = host.store.catalog_entry(id).await.unwrap();
        assert!(!is_archived(&entry));
        assert_eq!(entry.revision, 0);
    }
    assert!(
        host.saved_chat_organization_receipt(cwd, parent, request)
            .await
            .unwrap()
            .is_none()
    );
    host.shutdown().await.unwrap();
}
