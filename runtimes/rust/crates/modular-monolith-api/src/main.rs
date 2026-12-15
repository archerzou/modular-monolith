use std::net::SocketAddr;

use axum::serve::ListenerExt;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    // Console output, plus OTLP /v1/logs with the request's trace id once an OTLP endpoint is set.
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with(tracing_subscriber::fmt::layer())
        .with(modular_monolith_common::telemetry::OtlpLogLayer)
        .init();

    let config = modular_monolith_api::AppConfig::from_env()?;
    let port = config.port;
    let app = modular_monolith_api::build_app(config).await?;

    let bind_addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("Rust Modular Monolith listening on http://{bind_addr}");
    // Responses are written in one piece, so Nagle's algorithm has nothing to merge and can only hold
    // back the tail of a response until the client acknowledges the rest.
    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await?
        .tap_io(|stream| {
            if let Err(error) = stream.set_nodelay(true) {
                tracing::debug!(%error, "Could not set TCP_NODELAY on an accepted connection");
            }
        });
    // Client addresses feed the per-IP rate limiter on the auth endpoints.
    axum::serve(
        listener,
        app.router
            .clone()
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    app.shutdown().await;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}
