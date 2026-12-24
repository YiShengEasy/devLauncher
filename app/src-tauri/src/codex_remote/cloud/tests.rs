use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

type Handler = fn(&str, &str, &Value) -> Result<Value, Failure>;
tokio::task_local! { pub(super) static DIRECTORY: Handler; }

const LOCAL: &str = "phone-local";
const HOST: &str = "AAAAAAAAAAAAAAAAAAAAAA";
const PHONE: &str = "BBBBBBBBBBBBBBBBBBBBBB";
const PEER: &str = "CCCCCCCCCCCCCCCCCCCCCC";
const ROUTE: &str = "DDDDDDDDDDDDDDDDDDDDDD";

#[derive(Default)]
struct TestHooks(Mutex<Value>);
impl Hooks for TestHooks {
    fn save(&self, state: &Value) -> Result<(), String> {
        *self.0.lock().unwrap() = state.clone();
        Ok(())
    }
    fn devices(&self) -> Vec<Value> {
        vec![
            json!({"id":LOCAL,"name":"Phone","readOnly":false,"projects":[],"createdAt":now()}),
            json!({"id":"paired","name":"Remote","projects":[],"createdAt":now(),"readOnly":false,
            "groupBinding":format!("{HOST}.{PEER}"),"desktop":true,"desktopUntil":now()+60000}),
        ]
    }
    fn serve(
        &self,
        mut server: DuplexStream,
        scoped: bool,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            assert!(scoped);
            let mut request = vec![0; 100_000];
            server.read_exact(&mut request).await.unwrap();
            request.reverse();
            server.write_all(&request).await.unwrap();
        })
    }
}

fn fixture() -> Cloud {
    let host = json!({"id":HOST,"name":"Mac","token":"x".repeat(43),"owner":true,"pending":false,"expiresAt":now()+60000});
    let phone = json!({"id":PHONE,"name":"Phone","token":"y".repeat(43),"owner":false,"pending":false,"expiresAt":now()+60000,"favorites":[HOST]});
    let raw = json!({"host":host,"phones":[[LOCAL,phone]]});
    let saved = Saved::load(raw.clone()).unwrap();
    assert_eq!(saved.encode(), raw);
    let list = vec![
        Device {
            identity: saved.host.as_ref().unwrap().identity.clone(),
            online: true,
            last_seen: now(),
            favorite: false,
        },
        Device {
            identity: saved.phones[LOCAL].identity.clone(),
            online: true,
            last_seen: now(),
            favorite: false,
        },
    ];
    let state = State {
        seen: now(),
        saved,
        list,
        turn: true,
        group: Some(Pool::fixture("generation")),
        ..State::default()
    };
    Cloud(Arc::new(Inner {
        state: Mutex::new(state),
        hooks: Arc::new(TestHooks::default()),
        serial: Default::default(),
        route_refresh: Default::default(),
        worker: Default::default(),
    }))
}

#[tokio::test]
async fn encrypted_store_projection_and_expiry() {
    let c = fixture();
    let h = c.status(None);
    let p = c.status(Some(LOCAL));
    assert_eq!(h["devices"][1]["localId"], LOCAL);
    assert!(p["devices"][1].get("localId").is_none());
    assert_eq!(p["devices"][0]["favorite"], true);
    assert!(!h.to_string().contains("token") && !p.to_string().contains("token"));
    assert!(c.allowed(LOCAL));
    assert!(c
        .run(json!({"operation":"invite"}), Some(LOCAL))
        .await
        .is_err());
    c.state().seen = now() - 45001;
    assert_eq!(c.status(None)["devices"], json!([]));
    assert!(!c.allowed(LOCAL));
    c.shutdown();
}

#[tokio::test]
async fn desktop_approves_only_existing_grants_and_handoff_is_private() {
    DIRECTORY.scope(|path,token,body|{
        assert_eq!(token,"x".repeat(43));
        Ok(match path{
            "v2/sessions/list"=>json!({"targets":[PEER],"incoming":[
                {"id":ROUTE,"source":PEER,"target":HOST,"purpose":"desktop","approved":false,"redeemed":false,"expiresAt":now()+50000},
                {"id":"E".repeat(22),"source":PEER,"target":HOST,"purpose":"pair","approved":false,"redeemed":false,"expiresAt":now()+50000}
            ],"outgoing":[{"id":"F".repeat(22),"source":HOST,"target":PEER,"purpose":"desktop","approved":true,"redeemed":false,"expiresAt":now()+50000}]}),
            "v2/sessions/approve"=>{assert_eq!(body,&json!({"id":ROUTE,"purpose":"desktop","generation":"generation"}));Value::Null}
            "v2/sessions/handoff"=>json!({"id":body["id"],"expiresAt":now()+10000,"code":"h".repeat(43)}),
            "v2/sessions"=>json!({"id":"P".repeat(22),"source":HOST,"target":PEER,"purpose":"pair","approved":false,"expiresAt":now()+50000}),
            "v2/sessions/close"=>Value::Null,
            _=>panic!("unexpected request {path}")
        })
    },async {
        let c=fixture();
        assert!(c.poll_routes().await);
        let view=c.status(None);
        assert_eq!(view["routes"]["incoming"][0]["approved"],true);
        assert_eq!(view["routes"]["incoming"][1]["approved"],false);
        assert!(c.status(Some(LOCAL)).get("routes").is_none());
        let reply=c.run(json!({"operation":"routeOpen","id":"F".repeat(22)}),None).await.unwrap();
        assert_eq!(reply["routeHandoff"]["code"],"h".repeat(43));
        assert!(!c.status(None).to_string().contains("code"));
        let cmd=json!({"operation":"routeRequest","id":PEER,"purpose":"pair"});
        c.run(cmd.clone(),None).await.unwrap();
        assert_eq!(c.status(None)["routes"]["outgoing"][1]["target"],PEER);
        assert!(c.run(cmd,None).await.is_err());
        c.run(json!({"operation":"routeClose","id":"P".repeat(22)}),None).await.unwrap();
        assert_eq!(c.status(None)["routes"]["outgoing"].as_array().unwrap().len(),1);
    }).await
}

#[tokio::test]
async fn managed_ice_is_consumed_once_by_exact_peer_and_purpose() {
    DIRECTORY.scope(|path,token,body|{
        match path{
            "v1/heartbeat"=>{assert_eq!(token,"y".repeat(43));Ok(Value::Null)}
            "v1/relay"=>{
                assert_eq!(token,"x".repeat(43));
                assert_eq!(body["peerToken"],"y".repeat(43));
                let end=now()/1000+240;
                let lease=json!({"expiresAt":end*1000,"username":format!("{end}:{}","a".repeat(32)),"credential":"A".repeat(27)+"="});
                Ok(json!({"host":lease,"phone":lease}))
            }
            _=>panic!("unexpected request")
        }
    },async{
        let c=fixture();
        let reply=c.issue_relay(LOCAL,"desktop",true).await.unwrap();
        let key=reply["leaseId"].as_str();
        assert_eq!(key.unwrap().len(),32);
        assert!(c.take_relay(LOCAL,"data",key).is_err());
        assert!(c.take_relay(LOCAL,"desktop",None).is_err());
        assert!(c.take_relay(LOCAL,"desktop",key).is_ok());
        assert!(c.take_relay(LOCAL,"desktop",key).is_err());
    }).await
}

#[tokio::test]
async fn portal_exchanges_larger_than_the_local_buffer_are_drained() {
    tokio::time::timeout(Duration::from_secs(3), async {
        let (a, b) = tokio::io::duplex(1000);
        let client = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut server = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        let payload: Vec<u8> = (0..100000).map(|n| n as u8).collect();
        let first = bytes::Bytes::copy_from_slice(&payload[..90000]);
        let task = tokio::spawn(portal::exchange(
            client,
            first,
            Arc::new(TestHooks::default()),
            true,
        ));
        server
            .send(Message::binary(payload[90000..].to_vec()))
            .await
            .unwrap();
        let mut response = Vec::new();
        while let Some(Ok(Message::Binary(data))) = server.next().await {
            assert!(data.len() <= 32768);
            response.extend_from_slice(&data);
        }
        task.await.unwrap();
        assert_eq!(response, payload.into_iter().rev().collect::<Vec<_>>());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn persistent_join_secrets_stay_in_owner_store() {
    let c = fixture();
    let code = "ABCD-EFGH-2345";
    assert!(group_code(code) && group_code("abcdefgh2345"));
    assert!(!group_code("ABCD-EFGH-2341"));
    let directory: Handler = |path, token, body| {
        assert_eq!(token, "x".repeat(43));
        match path {
            "v1/join-code/set" => {
                assert_eq!(body["password"], "test-pass");
                Ok(json!({"code":"ABCD-EFGH-2345","renewalToken":"z".repeat(43)}))
            }
            "v1/join-code/disable" => Ok(Value::Null),
            _ => panic!("unexpected {path}"),
        }
    };
    DIRECTORY
        .scope(directory, async {
            let r = c
                .run(
                    json!({"operation":"joinSetup","password":"test-pass"}),
                    None,
                )
                .await
                .unwrap();
            assert_eq!(r["connectInvite"], code);
            for local in [None, Some(LOCAL)] {
                let status = c.status(local).to_string();
                assert!(!status.contains(code) && !status.contains("zzzzz"));
            }
            assert!(c
                .run(json!({"operation":"joinShow"}), Some(LOCAL))
                .await
                .is_err());
            let raw = c.state().saved.encode();
            assert!(!raw.to_string().contains("test-pass"));
            assert_eq!(Saved::load(raw).unwrap().join_code.as_deref(), Some(code));
            c.run(json!({"operation":"joinDisable"}), None)
                .await
                .unwrap();
            assert!(c.state().saved.join_code.is_none());
            assert!(c.allowed(LOCAL));
        })
        .await;
    c.shutdown();
}

#[tokio::test]
async fn membership_approval_requires_explicit_local_grant() {
    let c = fixture();
    let mut candidate = c.state().list[1].clone();
    candidate.identity.id = PEER.into();
    candidate.identity.pending = true;
    c.state().list.push(candidate);
    let grant = json!({"operation":"setApprover","id":PHONE,"on":true});
    let approve = json!({"operation":"approveMember","id":PEER});
    assert!(c.status(Some(LOCAL)).get("requests").is_none());
    assert!(c.run(grant.clone(), Some(LOCAL)).await.is_err());
    assert!(c.run(approve.clone(), Some(LOCAL)).await.is_err());
    c.run(grant, None).await.unwrap();
    assert_eq!(c.status(Some(LOCAL))["requests"][0]["id"], PEER);
    assert!(c
        .run(json!({"operation":"approveMember","id":HOST}), Some(LOCAL))
        .await
        .is_err());
    DIRECTORY.scope(|path, token, body| {
        assert_eq!(token,"x".repeat(43));
        Ok(match path {
            "v1/approve" => {assert_eq!(body["id"],PEER); Value::Null},
            "v1/heartbeat" => json!({}),
            "v1/devices" => json!([HOST,PHONE,PEER].map(|id|json!({"id":id,"name":"test","owner":id==HOST,"pending":false,"expiresAt":now()+60000,"online":true,"lastSeen":now(),"favorite":false}))),
            _=>panic!("unexpected {path}"),
        })
    },async {
        c.run(approve.clone(), Some(LOCAL)).await.unwrap();
        assert_eq!(c.status(Some(LOCAL))["requests"],json!([]));
        assert!(c.run(approve, Some(LOCAL)).await.is_err());
    }).await;
    c.run(
        json!({"operation":"setApprover","id":PHONE,"on":false}),
        None,
    )
    .await
    .unwrap();
    assert!(c.status(Some(LOCAL)).get("requests").is_none());
    c.shutdown();
}

#[tokio::test]
async fn phone_desktop_approval_is_separate_one_use_and_bound_to_the_request() {
    let c = fixture();
    let mut peer = c.state().list[1].clone();
    peer.identity.id = PEER.into();
    c.state().list.push(peer);
    DIRECTORY.scope(|path,token,body|{
        assert_eq!(token,"x".repeat(43));
        Ok(match path {
            "v2/sessions/list"=>json!({"targets":[PEER],"incoming":[
                {"id":ROUTE,"source":PEER,"target":HOST,"purpose":"pair","approved":false,"redeemed":false,"expiresAt":now()+50000}
            ],"outgoing":[]}),
            "v2/sessions/approve" => {
                assert_eq!(body,&json!({"id":ROUTE,"purpose":"pair","generation":"generation"}));
                Value::Null
            },
            _=>panic!("unexpected {path}"),
        })
    },async {
        c.poll_routes().await;
        let grant = json!({"operation":"setDesktopApprover","id":PHONE,"on":true});
        let approve = json!({"operation":"approveDesktop","id":ROUTE,"source":PEER,"target":HOST,"purpose":"pair"});
        c.run(json!({"operation":"setApprover","id":PHONE,"on":true}),None).await.unwrap();
        assert!(c.run(grant.clone(),Some(LOCAL)).await.is_err());
        assert!(c.status(Some(LOCAL)).get("desktopRequests").is_none());
        assert!(c.run(approve.clone(),Some(LOCAL)).await.is_err());
        c.run(grant,None).await.unwrap();
        let mut wrong=approve.clone();
        wrong["source"]=json!(PHONE);
        assert!(c.run(wrong,Some(LOCAL)).await.is_err());
        c.run(approve.clone(),Some(LOCAL)).await.unwrap();
        assert!(c.run(approve,Some(LOCAL)).await.is_err());
        let phone=c.status(Some(LOCAL));
        let code=phone["desktopRequests"][0]["code"].as_str().unwrap();
        assert_eq!(code.len(),12);
        assert!(!c.status(None).to_string().contains(code));
        assert!(!c.state().saved.encode().to_string().contains(code));
        let binding=format!("{HOST}.{PEER}");
        assert!(c.consume_phone_code(&format!("{HOST}.{PHONE}"),code,ROUTE).is_none());
        assert!(c.consume_phone_code(&binding,code,PHONE).is_none());
        assert_eq!(c.consume_phone_code(&binding,code,ROUTE).as_deref(),Some(ROUTE));
        assert!(c.consume_phone_code(&binding,code,ROUTE).is_none());
        c.complete_phone_pair(ROUTE,"new");
        let mut rows=c.0.hooks.devices();
        rows.push(json!({"id":"new","desktopOnly":true,"readOnly":false,"projects":[],"groupBinding":binding,"createdAt":now()}));
        c.state().routes=None;
        assert_eq!(c.desktop_claim(&rows,None).unwrap()["request"],ROUTE);
        assert!(c.desktop_claim(&rows,Some((ROUTE,"wrong"))).is_none());
        assert!(c.desktop_claim(&rows,Some((ROUTE,"new"))).is_some());
        assert!(c.desktop_claim(&rows,None).is_none());
    }).await;
    c.shutdown();
}

#[cfg(target_os = "macos")]
pub(crate) async fn approved_pair() -> (Cloud, Value, Value) {
    let c = fixture();
    let mut peer = c.state().list[1].clone();
    peer.identity.id = PEER.into();
    c.state().list.push(peer);
    DIRECTORY.scope(|path,_,_|match path {
        "v2/sessions/list"=>Ok(json!({"targets":[PEER],"incoming":[
            {"id":ROUTE,"source":PEER,"target":HOST,"purpose":"pair","approved":false,"redeemed":false,"expiresAt":now()+50000}
        ],"outgoing":[]})),
        "v2/sessions/approve"=>Ok(Value::Null),
        _=>panic!("unexpected {path}")
    }, async {
        c.poll_routes().await;
        c.run(json!({"operation":"setDesktopApprover","id":PHONE,"on":true}),None).await.unwrap();
        c.run(json!({"operation":"approveDesktop","id":ROUTE,"source":PEER,"target":HOST,"purpose":"pair"}),Some(LOCAL)).await.unwrap();
    }).await;
    let request = c.status(Some(LOCAL))["desktopRequests"][0].clone();
    let phone = c.0.hooks.devices()[0].clone();
    (c, request, phone)
}

#[tokio::test]
async fn temporary_desktop_identity_is_never_saved_and_explicit_exit_leaves() {
    let c = fixture();
    *c.state() = State::default();
    let handler: Handler = |path, token, data| match path {
        "v1/join-code/enroll" => {
            assert_eq!(data["temporary"], true);
            assert!(data.get("clientPid").is_none());
            Ok(
                json!({"device":{"id":PEER,"owner":false,"name":"Travel","pending":true,"expiresAt":now()+60000},"token":"m".repeat(43)}),
            )
        }
        "v1/leave" => {
            assert_eq!(token, "m".repeat(43));
            Ok(Value::Null)
        }
        _ => panic!("unexpected request {path}"),
    };
    DIRECTORY.scope(handler,async {
        c.run(json!({"operation":"join","code":"ABCD-EFGH-2345","password":"test-pass","name":"Travel","temporary":true,"clientPid":12345}),None).await.unwrap();
        assert_eq!(c.status(None)["temporary"],true);
        assert!(c.state().saved.encode().is_null());
        c.run(json!({"operation":"leave"}),None).await.unwrap();
        assert_eq!(c.status(None)["enabled"],false);
    }).await;
    c.shutdown();
}
