use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

pub async fn verify(client: &Client, base: &str, token: &str, buyer_token: &str, product_id: Uuid) {
    let url = format!("{base}/api/inventory/purchase-orders");
    assert_eq!(
        client
            .get(&url)
            .bearer_auth(buyer_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    for payload in [
        json!({"productId": product_id, "supplier":" ", "quantity":1}),
        json!({"productId": product_id, "supplier":"Allied", "quantity":1_000_001}),
    ] {
        assert_eq!(
            client
                .post(&url)
                .bearer_auth(token)
                .json(&payload)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    let unknown = Uuid::now_v7();
    assert_eq!(
        client
            .post(format!("{url}/{unknown}/cancel"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let open = || {
        client.post(&url).bearer_auth(token).json(&json!({
            "productId":product_id,"supplier":"  Allied Supply  ","quantity":5
        }))
    };
    let res = open().send().await.unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let order: Value = res.json().await.unwrap();
    let id = order["purchaseOrderId"].as_str().unwrap();
    let receive = |quantity: i32, reference: &str| {
        client
            .post(format!("{url}/{id}/receive"))
            .bearer_auth(token)
            .json(&json!({"quantity":quantity,"receiptReference":reference}))
    };
    let before: Value = client
        .get(format!("{base}/api/inventory/stock/{product_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let (first, duplicate) =
        tokio::join!(receive(2, " ASN-201 ").send(), receive(2, "ASN-201").send(),);
    assert_eq!(first.unwrap().status(), StatusCode::NO_CONTENT);
    assert_eq!(duplicate.unwrap().status(), StatusCode::NO_CONTENT);
    assert_eq!(
        receive(1, "ASN-201").send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        receive(4, "ASN-202").send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let cancel = || client.post(format!("{url}/{id}/cancel")).bearer_auth(token);
    assert_eq!(
        cancel().send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        cancel().send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        receive(2, "ASN-201").send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        receive(1, "ASN-202").send().await.unwrap().status(),
        StatusCode::CONFLICT
    );

    let completed: Value = open().send().await.unwrap().json().await.unwrap();
    let complete_id = completed["purchaseOrderId"].as_str().unwrap();
    let full = client
        .post(format!("{url}/{complete_id}/receive"))
        .bearer_auth(token)
        .json(&json!({"quantity":5,"receiptReference":"ASN-201"}))
        .send()
        .await
        .unwrap();
    assert_eq!(full.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        client
            .post(format!("{url}/{complete_id}/cancel"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    let page: Value = client
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page["page"], 1);
    let orders = page["items"].as_array().unwrap();
    assert_eq!(orders[0]["id"], complete_id);
    assert_eq!(orders[0]["status"], "Received");
    assert_eq!(orders[1]["id"], id);
    assert_eq!(orders[1]["supplier"], "Allied Supply");
    assert_eq!(orders[1]["status"], "Cancelled");
    assert_eq!(orders[1]["receivedQuantity"], 2);
    let after: Value = client
        .get(format!("{base}/api/inventory/stock/{product_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        after["quantityOnHand"].as_i64().unwrap(),
        before["quantityOnHand"].as_i64().unwrap() + 7
    );
}
