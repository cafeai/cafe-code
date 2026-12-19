use super::generic_io::{
    run_event_loop_with_io, BoundedLineReader, ReadLineOutcome, LINE_BUF_SHRINK_THRESHOLD,
};
use super::*;
use tokio::io::{AsyncBufReadExt, BufReader, DuplexStream};

struct ChannelReader {
    rx: mpsc::UnboundedReceiver<io::Result<Vec<u8>>>,
    pending: VecDeque<u8>,
    delivered_tx: mpsc::UnboundedSender<usize>,
}

impl ChannelReader {
    fn new() -> (
        mpsc::UnboundedSender<io::Result<Vec<u8>>>,
        mpsc::UnboundedReceiver<usize>,
        Self,
    ) {
        let (chunk_tx, chunk_rx) = mpsc::unbounded_channel();
        let (delivered_tx, delivered_rx) = mpsc::unbounded_channel();
        (
            chunk_tx,
            delivered_rx,
            Self {
                rx: chunk_rx,
                pending: VecDeque::new(),
                delivered_tx,
            },
        )
    }
}

impl AsyncRead for ChannelReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if !self.pending.is_empty() {
            let take = buf.remaining().min(self.pending.len());
            for _ in 0..take {
                if let Some(byte) = self.pending.pop_front() {
                    buf.put_slice(&[byte]);
                }
            }
            let _ = self.delivered_tx.send(take);
            return Poll::Ready(Ok(()));
        }

        match self.rx.poll_recv(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(None) => Poll::Ready(Ok(())),
            Poll::Ready(Some(Err(err))) => Poll::Ready(Err(err)),
            Poll::Ready(Some(Ok(chunk))) => {
                let take = buf.remaining().min(chunk.len());
                buf.put_slice(&chunk[..take]);
                if take < chunk.len() {
                    self.pending.extend(&chunk[take..]);
                }
                let _ = self.delivered_tx.send(take);
                Poll::Ready(Ok(()))
            }
        }
    }
}

struct RepeatingReader {
    remaining: usize,
    byte: u8,
}

impl AsyncRead for RepeatingReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let take = buf.remaining().min(self.remaining);
        if take > 0 {
            let slice = buf.initialize_unfilled_to(take);
            slice.fill(self.byte);
            buf.advance(take);
            self.remaining -= take;
        }
        Poll::Ready(Ok(()))
    }
}

fn make_test_bridge_state() -> (
    BridgeState,
    mpsc::UnboundedSender<TaskResult>,
    mpsc::UnboundedReceiver<TaskResult>,
) {
    let (result_tx, result_rx) = mpsc::unbounded_channel();
    let state = BridgeState {
        connection_path: std::path::PathBuf::new(),
        target: BridgeTarget::CafeCode,
        protocol_version: DEFAULT_PROTOCOL_VERSION.to_owned(),
        next_slot_id: 1,
        active_tasks: HashMap::new(),
        result_tx: result_tx.clone(),
        wq: WriteQueue::new(),
    };
    (state, result_tx, result_rx)
}

fn insert_active_task(state: &mut BridgeState, slot_id: u64, rpc_id: f64) -> oneshot::Receiver<()> {
    let (cancel_tx, cancel_rx) = oneshot::channel();
    state.active_tasks.insert(
        slot_id,
        ActiveTask {
            rpc_id: Some(RpcIdKey::Number(rpc_id.to_bits())),
            cancel_tx: Some(cancel_tx),
        },
    );
    state.next_slot_id = state.next_slot_id.max(slot_id + 1);
    cancel_rx
}

async fn read_json_line(reader: &mut BufReader<DuplexStream>) -> Value {
    let mut line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
        .await
        .expect("timed out waiting for stdout reply")
        .expect("failed reading stdout reply");
    assert!(n > 0, "unexpected EOF while waiting for stdout reply");
    serde_json::from_str(line.trim_end_matches('\n')).expect("stdout reply must be valid JSON")
}

#[tokio::test(flavor = "current_thread")]
async fn bounded_line_reader_preserves_partial_line_across_select_cancellation() {
    let (chunk_tx, mut delivered_rx, reader) = ChannelReader::new();
    let mut line_reader = BoundedLineReader::new(BufReader::new(reader), 256);
    let mut line = Vec::new();

    let part1 = b"{\"jsonrpc\":\"2.0\",";
    chunk_tx.send(Ok(part1.to_vec())).unwrap();
    tokio::select! {
        biased;
        outcome = line_reader.next_line_into(&mut line) => {
            panic!("expected cancellation before newline, got {outcome:?}");
        }
        delivered = delivered_rx.recv() => {
            assert_eq!(delivered, Some(part1.len()));
        }
    }
    assert_eq!(line_reader.buffered_len(), part1.len());
    assert!(line.is_empty());

    // Split a 3-byte UTF-8 character (`日`: E6 97 A5) across a second cancellation boundary.
    let part2 = b"\"id\":\"\xE6\x97";
    chunk_tx.send(Ok(part2.to_vec())).unwrap();
    tokio::select! {
        biased;
        outcome = line_reader.next_line_into(&mut line) => {
            panic!("expected cancellation before newline, got {outcome:?}");
        }
        delivered = delivered_rx.recv() => {
            assert_eq!(delivered, Some(part2.len()));
        }
    }
    assert_eq!(line_reader.buffered_len(), part1.len() + part2.len());
    assert!(line.is_empty());

    let part3 = b"\xA5\",\"method\":\"tools/list\"}\n";
    chunk_tx.send(Ok(part3.to_vec())).unwrap();
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        line_reader.next_line_into(&mut line),
    )
    .await
    .expect("timed out reading completed line");
    assert_eq!(outcome, ReadLineOutcome::Line);
    assert_eq!(
        std::str::from_utf8(&line).unwrap(),
        "{\"jsonrpc\":\"2.0\",\"id\":\"日\",\"method\":\"tools/list\"}"
    );
    assert_eq!(line_reader.buffered_len(), 0);
}

#[tokio::test(flavor = "current_thread")]
async fn bounded_line_reader_enforces_exact_limit_and_rejects_oversize_without_newline() {
    let mut line = Vec::new();

    // Exact boundary in one chunk, coalesced lines in one chunk, and CRLF boundaries.
    let input = b"0123456789abcdef\n0123456789abcdef\nfedcba9876543210\n0123456789abcde\r\n0123456789abcdef\r\n";
    let mut reader = BoundedLineReader::new(io::Cursor::new(input.as_slice()), 16);

    assert_eq!(
        reader.next_line_into(&mut line).await,
        ReadLineOutcome::Line
    );
    assert_eq!(line, b"0123456789abcdef");

    assert_eq!(
        reader.next_line_into(&mut line).await,
        ReadLineOutcome::Line
    );
    assert_eq!(line, b"0123456789abcdef");

    assert_eq!(
        reader.next_line_into(&mut line).await,
        ReadLineOutcome::Line
    );
    assert_eq!(line, b"fedcba9876543210");

    assert_eq!(
        reader.next_line_into(&mut line).await,
        ReadLineOutcome::Line
    );
    assert_eq!(line, b"0123456789abcde\r");

    // 16 payload bytes + '\r' = 17 bytes before '\n' exceeds the 16-byte limit.
    assert_eq!(
        reader.next_line_into(&mut line).await,
        ReadLineOutcome::Oversize
    );
    assert!(line.is_empty());
    assert_eq!(reader.buffered_len(), 0);

    // Exact boundary split across chunks with trailing '\n' in its own chunk.
    let (split_tx, _split_delivered_rx, split_reader) = ChannelReader::new();
    let mut split_line_reader = BoundedLineReader::new(BufReader::new(split_reader), 16);
    split_tx.send(Ok(b"0123456789".to_vec())).unwrap();
    split_tx.send(Ok(b"abcdef".to_vec())).unwrap();
    split_tx.send(Ok(b"\n".to_vec())).unwrap();
    assert_eq!(
        split_line_reader.next_line_into(&mut line).await,
        ReadLineOutcome::Line
    );
    assert_eq!(line, b"0123456789abcdef");

    // Oversize without '\n' or EOF, interrupted mid-read by cancellation.
    let (chunk_tx, mut delivered_rx, ch_reader) = ChannelReader::new();
    let mut bounded = BoundedLineReader::new(BufReader::new(ch_reader), 16);
    chunk_tx.send(Ok(b"0123456789".to_vec())).unwrap();
    tokio::select! {
        biased;
        outcome = bounded.next_line_into(&mut line) => {
            panic!("expected cancellation before oversize, got {outcome:?}");
        }
        delivered = delivered_rx.recv() => {
            assert_eq!(delivered, Some(10));
        }
    }
    assert_eq!(bounded.buffered_len(), 10);
    assert!(bounded.buffer_capacity() <= 16);

    // 10 + 7 = 17 > 16 with no newline and stream still open: must fail immediately.
    chunk_tx.send(Ok(b"abcdefg".to_vec())).unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(5), bounded.next_line_into(&mut line))
        .await
        .expect("oversize line must reject immediately without waiting for newline or EOF");
    assert_eq!(outcome, ReadLineOutcome::Oversize);
    assert!(line.is_empty());
    assert_eq!(bounded.buffered_len(), 0);
    assert!(bounded.buffer_capacity() <= 16);
    drop(chunk_tx);

    // Oversize followed immediately by EOF (no newline) reports Oversize, not Eof.
    let mut eof_oversize = BoundedLineReader::new(io::Cursor::new(vec![b'x'; 17]), 16);
    assert_eq!(
        eof_oversize.next_line_into(&mut line).await,
        ReadLineOutcome::Oversize
    );
    assert!(line.is_empty());

    // Unbounded stream against production MAX_MESSAGE_BYTES rejects immediately without OOM.
    let mut prod_bounded = BoundedLineReader::new(
        BufReader::new(RepeatingReader {
            remaining: usize::MAX,
            byte: b'x',
        }),
        MAX_MESSAGE_BYTES,
    );
    assert_eq!(
        prod_bounded.next_line_into(&mut line).await,
        ReadLineOutcome::Oversize
    );
    assert!(line.is_empty());
    assert_eq!(prod_bounded.buffered_len(), 0);
    assert!(prod_bounded.buffer_capacity() <= LINE_BUF_SHRINK_THRESHOLD);
}

#[tokio::test(flavor = "current_thread")]
async fn bounded_line_reader_handles_eof_interrupted_io_error_and_buffer_shrink() {
    let mut line = Vec::new();

    // Clean EOF after complete line clears `out`.
    let mut clean = BoundedLineReader::new(io::Cursor::new(b"hello\n".as_slice()), 64);
    assert_eq!(clean.next_line_into(&mut line).await, ReadLineOutcome::Line);
    assert_eq!(line, b"hello");
    assert_eq!(clean.next_line_into(&mut line).await, ReadLineOutcome::Eof);
    assert!(line.is_empty());
    assert_eq!(clean.buffered_len(), 0);

    // Unterminated partial line at EOF is discarded cleanly (matches stdio_unix & localBridge.ts).
    line = b"stale".to_vec();
    let mut truncated =
        BoundedLineReader::new(io::Cursor::new(b"partial-without-newline".as_slice()), 64);
    assert_eq!(
        truncated.next_line_into(&mut line).await,
        ReadLineOutcome::Eof
    );
    assert!(line.is_empty());
    assert_eq!(truncated.buffered_len(), 0);

    // EINTR mid-line retries without dropping buffered prefix bytes.
    let (eintr_tx, _eintr_delivered, eintr_reader) = ChannelReader::new();
    let mut eintr = BoundedLineReader::new(BufReader::new(eintr_reader), 64);
    eintr_tx.send(Ok(b"part1".to_vec())).unwrap();
    eintr_tx
        .send(Err(io::Error::new(io::ErrorKind::Interrupted, "eintr")))
        .unwrap();
    eintr_tx.send(Ok(b"part2\n".to_vec())).unwrap();
    assert_eq!(eintr.next_line_into(&mut line).await, ReadLineOutcome::Line);
    assert_eq!(line, b"part1part2");

    // Non-Interrupted I/O error reports IoError and clears buffered state.
    let (err_tx, _err_delivered, err_reader) = ChannelReader::new();
    let mut failing = BoundedLineReader::new(BufReader::new(err_reader), 64);
    err_tx.send(Ok(b"partial".to_vec())).unwrap();
    err_tx
        .send(Err(io::Error::new(io::ErrorKind::BrokenPipe, "broken")))
        .unwrap();
    line = b"stale".to_vec();
    assert_eq!(
        failing.next_line_into(&mut line).await,
        ReadLineOutcome::IoError
    );
    assert!(line.is_empty());
    assert_eq!(failing.buffered_len(), 0);

    // Large valid line (> 64 KiB) shrinks buffers back after subsequent lines.
    let mut large_input = vec![b'a'; 128 * 1024];
    large_input.push(b'\n');
    large_input.extend_from_slice(b"ok\n");
    let mut shrink_reader = BoundedLineReader::new(io::Cursor::new(large_input), MAX_MESSAGE_BYTES);
    assert_eq!(
        shrink_reader.next_line_into(&mut line).await,
        ReadLineOutcome::Line
    );
    assert_eq!(line.len(), 128 * 1024);
    assert_eq!(
        shrink_reader.next_line_into(&mut line).await,
        ReadLineOutcome::Line
    );
    assert_eq!(line, b"ok");
    assert!(shrink_reader.buffer_capacity() <= LINE_BUF_SHRINK_THRESHOLD);
    assert!(line.capacity() <= LINE_BUF_SHRINK_THRESHOLD);
}

#[tokio::test(flavor = "current_thread")]
async fn generic_event_loop_preserves_partial_request_when_response_arrives_mid_read() {
    let (mut state, result_tx, mut result_rx) = make_test_bridge_state();
    let _cancel_rx1 = insert_active_task(&mut state, 1, 1.0);
    let mut cancel_rx2 = insert_active_task(&mut state, 2, 2.0);
    let _cancel_rx3 = insert_active_task(&mut state, 3, 3.0);

    let (chunk_tx, mut delivered_rx, stdin_reader) = ChannelReader::new();
    let (stdout_reader, stdout_writer) = tokio::io::duplex(64 * 1024);
    let mut stdout_lines = BufReader::new(stdout_reader);

    let loop_task = tokio::spawn(async move {
        run_event_loop_with_io(
            &mut state,
            &mut result_rx,
            BufReader::new(stdin_reader),
            stdout_writer,
            MAX_MESSAGE_BYTES,
        )
        .await
    });

    // 1. Send prefix of request 10 (no newline), wait until buffered mid-read.
    let req_part1 = b"{\"jsonrpc\":\"2.0\",\"id\":10,";
    chunk_tx.send(Ok(req_part1.to_vec())).unwrap();
    assert_eq!(delivered_rx.recv().await, Some(req_part1.len()));
    tokio::task::yield_now().await;

    // 2. Deliver completed response for slot 1 while request 10 is mid-read.
    result_tx
        .send(TaskResult {
            slot_id: 1,
            rpc_id: Some(RpcIdKey::Number(1.0_f64.to_bits())),
            reply: Some(Bytes::from_static(
                b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n",
            )),
            negotiated_protocol_version: None,
        })
        .unwrap();

    let reply1 = read_json_line(&mut stdout_lines).await;
    assert_eq!(
        reply1,
        serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": {"ok": true}})
    );

    // 3. Finish request 10: must parse intact with id=10 (not corrupted into Invalid MCP request).
    let req_part2 = b"\"method\":\"tools/list\"}\n";
    chunk_tx.send(Ok(req_part2.to_vec())).unwrap();
    assert_eq!(delivered_rx.recv().await, Some(req_part2.len()));
    let reply2 = read_json_line(&mut stdout_lines).await;
    assert_eq!(reply2["jsonrpc"], "2.0");
    assert_eq!(reply2["id"], 10);
    assert_eq!(
        reply2["error"]["message"],
        "Cafe Code MCP is unavailable. This session's connection could not be read. No request was sent. Start a new provider session to reconnect."
    );

    // 4. Split a notifications/cancelled frame across a competing response for slot 3.
    let cancel_part1 = b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/cancelled\",";
    chunk_tx.send(Ok(cancel_part1.to_vec())).unwrap();
    assert_eq!(delivered_rx.recv().await, Some(cancel_part1.len()));
    tokio::task::yield_now().await;

    result_tx
        .send(TaskResult {
            slot_id: 3,
            rpc_id: Some(RpcIdKey::Number(3.0_f64.to_bits())),
            reply: Some(Bytes::from_static(
                b"{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"done\":true}}\n",
            )),
            negotiated_protocol_version: None,
        })
        .unwrap();

    let reply3 = read_json_line(&mut stdout_lines).await;
    assert_eq!(
        reply3,
        serde_json::json!({"jsonrpc": "2.0", "id": 3, "result": {"done": true}})
    );
    assert!(matches!(
        cancel_rx2.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));

    let cancel_part2 = b"\"params\":{\"requestId\":2}}\n";
    chunk_tx.send(Ok(cancel_part2.to_vec())).unwrap();
    tokio::time::timeout(Duration::from_secs(5), cancel_rx2)
        .await
        .expect("timed out waiting for slot 2 cancellation")
        .expect("slot 2 cancel sender dropped without signalling");

    drop(chunk_tx);
    let exit = tokio::time::timeout(Duration::from_secs(5), loop_task)
        .await
        .expect("timed out waiting for event loop EOF exit")
        .expect("event loop task panicked");
    assert_eq!(exit, Ok(()));
}

#[tokio::test(flavor = "current_thread")]
async fn generic_event_loop_rejects_oversize_line_without_newline_and_cancels_active_tasks() {
    let (mut state, result_tx, mut result_rx) = make_test_bridge_state();
    let _cancel_rx1 = insert_active_task(&mut state, 1, 1.0);
    let cancel_rx2 = insert_active_task(&mut state, 2, 2.0);

    let (chunk_tx, mut delivered_rx, stdin_reader) = ChannelReader::new();
    let (stdout_reader, stdout_writer) = tokio::io::duplex(64 * 1024);
    let mut stdout_lines = BufReader::new(stdout_reader);

    let loop_task = tokio::spawn(async move {
        run_event_loop_with_io(
            &mut state,
            &mut result_rx,
            BufReader::new(stdin_reader),
            stdout_writer,
            64,
        )
        .await
    });

    // Buffer 40 bytes, interrupt with slot 1's reply, then push 25 more bytes (65 > 64) with no '\n'.
    chunk_tx.send(Ok(vec![b'a'; 40])).unwrap();
    assert_eq!(delivered_rx.recv().await, Some(40));
    tokio::task::yield_now().await;

    result_tx
        .send(TaskResult {
            slot_id: 1,
            rpc_id: Some(RpcIdKey::Number(1.0_f64.to_bits())),
            reply: Some(Bytes::from_static(
                b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n",
            )),
            negotiated_protocol_version: None,
        })
        .unwrap();
    let reply1 = read_json_line(&mut stdout_lines).await;
    assert_eq!(reply1["id"], 1);

    chunk_tx.send(Ok(vec![b'b'; 25])).unwrap();
    let exit = tokio::time::timeout(Duration::from_secs(5), loop_task)
        .await
        .expect("oversize line must terminate event loop without waiting for newline or EOF")
        .expect("event loop task panicked");
    assert_eq!(exit, Err(()));

    tokio::time::timeout(Duration::from_secs(5), cancel_rx2)
        .await
        .expect("timed out waiting for slot 2 cancellation on oversize error")
        .expect("slot 2 cancel sender dropped without signalling");
    drop(chunk_tx);
}

#[tokio::test(flavor = "current_thread")]
async fn generic_event_loop_discards_unterminated_partial_line_on_eof_and_cancels_active_tasks() {
    let (mut state, _result_tx, mut result_rx) = make_test_bridge_state();
    let cancel_rx1 = insert_active_task(&mut state, 1, 1.0);

    let (chunk_tx, mut delivered_rx, stdin_reader) = ChannelReader::new();
    let (stdout_reader, stdout_writer) = tokio::io::duplex(64 * 1024);
    let mut stdout_lines = BufReader::new(stdout_reader);

    let loop_task = tokio::spawn(async move {
        run_event_loop_with_io(
            &mut state,
            &mut result_rx,
            BufReader::new(stdin_reader),
            stdout_writer,
            MAX_MESSAGE_BYTES,
        )
        .await
    });

    // Invalid UTF-8 line produces a single Invalid MCP request reply and keeps the loop alive.
    let invalid_utf8 = b"\xff\xfe\n";
    chunk_tx.send(Ok(invalid_utf8.to_vec())).unwrap();
    assert_eq!(delivered_rx.recv().await, Some(invalid_utf8.len()));
    let invalid_reply = read_json_line(&mut stdout_lines).await;
    assert_eq!(invalid_reply["id"], Value::Null);
    assert_eq!(invalid_reply["error"]["message"], "Invalid MCP request.");

    // Unterminated partial line followed immediately by EOF must cancel tasks and exit cleanly
    // without emitting a spurious error reply.
    let partial = b"{\"jsonrpc\":\"2.0\",\"id\":9";
    chunk_tx.send(Ok(partial.to_vec())).unwrap();
    assert_eq!(delivered_rx.recv().await, Some(partial.len()));
    tokio::task::yield_now().await;

    drop(chunk_tx);
    let exit = tokio::time::timeout(Duration::from_secs(5), loop_task)
        .await
        .expect("timed out waiting for event loop EOF exit")
        .expect("event loop task panicked");
    assert_eq!(exit, Ok(()));

    tokio::time::timeout(Duration::from_secs(5), cancel_rx1)
        .await
        .expect("timed out waiting for slot 1 cancellation on EOF")
        .expect("slot 1 cancel sender dropped without signalling");

    let mut trailing_stdout = Vec::new();
    stdout_lines
        .read_to_end(&mut trailing_stdout)
        .await
        .unwrap();
    assert!(trailing_stdout.is_empty());
}

#[tokio::test(flavor = "current_thread")]
async fn generic_event_loop_cancels_active_tasks_and_exits_cleanly_on_broken_stdout() {
    let (mut state, _result_tx, mut result_rx) = make_test_bridge_state();
    let cancel_rx1 = insert_active_task(&mut state, 1, 1.0);

    let (chunk_tx, _delivered_rx, stdin_reader) = ChannelReader::new();
    let (stdout_reader, stdout_writer) = tokio::io::duplex(64 * 1024);
    drop(stdout_reader);

    let loop_task = tokio::spawn(async move {
        run_event_loop_with_io(
            &mut state,
            &mut result_rx,
            BufReader::new(stdin_reader),
            stdout_writer,
            MAX_MESSAGE_BYTES,
        )
        .await
    });

    chunk_tx.send(Ok(b"not-json\n".to_vec())).unwrap();
    let exit = tokio::time::timeout(Duration::from_secs(5), loop_task)
        .await
        .expect("timed out waiting for broken stdout exit")
        .expect("event loop task panicked");
    assert_eq!(exit, Ok(()));

    tokio::time::timeout(Duration::from_secs(5), cancel_rx1)
        .await
        .expect("timed out waiting for slot 1 cancellation on broken stdout")
        .expect("slot 1 cancel sender dropped without signalling");
    drop(chunk_tx);
}
