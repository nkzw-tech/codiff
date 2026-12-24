//! Conditional reads only. GitHub still authorizes and validates every request.
//! gh exits with status 1 on HTTP 304, even with --include.
use super::*;

#[derive(Default)]
pub(in crate::inbox::worker) struct Response {
    pub pages: Vec<Value>,
    pub etag: Option<String>,
    pub modified: Option<String>,
    pub interval: Option<i64>,
    pub unchanged: bool,
}

fn parse(raw: &str, conditional: bool) -> Result<Response> {
    let mut rest = raw.trim_start();
    let mut response = Response::default();
    while !rest.is_empty() {
        let (status, mut body) =
            rest.split_once('\n').context("Missing GitHub response headers")?;
        ensure!(status.starts_with("HTTP/"), "Invalid GitHub response");
        let status = status.split_whitespace().nth(1);
        let mut next = false;
        while let Some((line, tail)) = body.split_once('\n') {
            body = tail;
            let line = line.trim();
            if line.is_empty() {
                break;
            }
            let Some((key, value)) = line.split_once(':') else { continue };
            let value = value.trim();
            match key.to_ascii_lowercase().as_str() {
                "etag" => response.etag = Some(value.to_owned()),
                "last-modified" => response.modified = Some(value.to_owned()),
                "x-poll-interval" => response.interval = value.parse().ok(),
                "link" => next = value.contains("rel=\"next\""),
                _ => {}
            }
        }
        if status == Some("304") {
            ensure!(
                conditional && response.pages.is_empty() && body.trim().is_empty(),
                "Unexpected GitHub 304"
            );
            response.unchanged = true;
            return Ok(response);
        }
        ensure!(status == Some("200"), "Unexpected GitHub response");
        // gh --paginate --include emits a separate HTTP header block for each page.
        let mut stream = serde_json::Deserializer::from_str(body).into_iter::<Value>();
        response.pages.push(stream.next().context("Missing GitHub response body")??);
        rest = body[stream.byte_offset()..].trim_start();
        ensure!(!next || !rest.is_empty(), "Incomplete GitHub pagination");
    }
    ensure!(!response.pages.is_empty(), "Missing GitHub response");
    // A validator for page one says nothing about changes on later pages.
    if response.pages.len() > 1 {
        response.etag = None;
        response.modified = None;
    }
    Ok(response)
}

#[derive(Debug)]
pub(super) struct RateLimited;

impl std::fmt::Display for RateLimited {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GitHub API rate limit exceeded")
    }
}
impl std::error::Error for RateLimited {}

pub(in crate::inbox::worker) async fn get(
    path: &str,
    condition: Option<String>,
) -> Result<Response> {
    let mut retry = true;
    loop {
        let mut cmd = Command::new("gh");
        cmd.env("GH_PROMPT_DISABLED", "1")
            .env("GH_HOST", "github.com")
            .args(["api", path, "--include", "--paginate"])
            .kill_on_drop(true)
            .stdin(Stdio::null());
        if path.starts_with("notifications?") {
            cmd.args(["-H", "X-GitHub-Api-Version: 2026-03-10"]);
        }
        if let Some(header) = &condition {
            cmd.args(["-H", header]);
        }
        let out =
            timeout(Duration::from_secs(90), cmd.output()).await.context("gh timed out")??;
        let error = String::from_utf8_lossy(&out.stderr);
        if out.status.success() || (out.status.code() == Some(1) && error.trim() == "gh: HTTP 304")
        {
            let response = parse(std::str::from_utf8(&out.stdout)?, condition.is_some())?;
            ensure!(out.status.success() || response.unchanged, "Failed GitHub read");
            return Ok(response);
        }
        if error.contains("HTTP 429") || error.to_ascii_lowercase().contains("rate limit") {
            return Err(RateLimited.into());
        }
        if retry && ["HTTP 502", "HTTP 503", "HTTP 504"].iter().any(|s| error.contains(s)) {
            retry = false;
            sleep(Duration::from_millis(250)).await;
            continue;
        }
        bail!("gh: {}", error.trim().chars().take(500).collect::<String>());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multi_page_reads_never_reuse_page_one_as_a_validator() {
        let first = "HTTP/2.0 200 OK\nETag: tag\r\nLink: <url>; rel=\"next\"\r\n\r\n[1]";
        assert!(parse(first, false).is_err());
        let pages = parse(
            &format!("{first}\nHTTP/2.0 200 OK\nETag: tag2\r\nLast-Modified: date\r\n\r\n[2]"),
            false,
        )
        .unwrap();
        assert_eq!(pages.pages, vec![json!([1]), json!([2])]);
        assert!(pages.etag.is_none() && pages.modified.is_none());
    }

    #[test]
    fn only_accept_a_standalone_conditional_304() {
        let response = "HTTP/1.1 304 Not Modified\r\nx-poll-interval: 180\r\n\r\n";
        assert_eq!(parse(response, true).unwrap().interval, Some(180));
        assert!(parse(response, false).is_err());
        assert!(parse(&format!("HTTP/2 200 OK\n\n[]\n{response}"), true).is_err());
        assert!(parse("HTTP/2 403 Forbidden\n\n{}", true).is_err());
        assert!(parse("HTTP/2 200 OK\n\n{", true).is_err());
    }
}
