use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

use tokio::io::ReadBuf;

use super::*;

enum ReadStep {
    Chunk(Vec<u8>),
    Error(io::ErrorKind),
    Eof,
}

struct ControlledReader {
    rx: mpsc::UnboundedReceiver<ReadStep>,
    pending_chunk: VecDeque<u8>,
    eof: bool,
    pending_notify: mpsc::UnboundedSender<()>,
}

impl ControlledReader {
    fn new() -> (
        mpsc::UnboundedSender<ReadStep>,
        Self,
        mpsc::UnboundedReceiver<()>,
    ) {
        let (step_tx, step_rx) = mpsc::unbounded_channel();
        let (pending_tx, pending_rx) = mpsc::unbounded_channel();
        (
            step_tx,
            Self {
                rx: step_rx,
                pending_chunk: VecDeque::new(),
                eof: false,
                pending_notify: pending_tx,
            },
            pending_rx,
        )
    }
}

impl AsyncRead for ControlledReader {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if !this.pending_chunk.is_empty() {
            let max_copy = buf.remaining().min(this.pending_chunk.len());
            let mut scratch = Vec::with_capacity(max_copy);
            for _ in 0..max_copy {
                if let Some(byte) = this.pending_chunk.pop_front() {
                    scratch.push(byte);
                }
            }
            buf.put_slice(&scratch);
            return Poll::Ready(Ok(()));
        }
        if this.eof {
            return Poll::Ready(Ok(()));
        }
        loop {
            match this.rx.poll_recv(cx) {
                Poll::Ready(Some(ReadStep::Chunk(bytes))) => {
                    if bytes.is_empty() {
                        continue;
                    }
                    let max_copy = buf.remaining().min(bytes.len());
                    buf.put_slice(&bytes[..max_copy]);
                    if max_copy < bytes.len() {
                        this.pending_chunk.extend(&bytes[max_copy..]);
                    }
                    return Poll::Ready(Ok(()));
                }
                Poll::Ready(Some(ReadStep::Error(kind))) => {
                    return Poll::Ready(Err(io::Error::new(kind, "injected read error")));
                }
                Poll::Ready(Some(ReadStep::Eof)) | Poll::Ready(None) => {
                    this.eof = true;
                    return Poll::Ready(Ok(()));
                }
                Poll::Pending => {
                    let _ = this.pending_notify.send(());
                    return Poll::Pending;
                }
            }
        }
    }
}

fn assert_bounded(frame_reader: &FrameReader) {
    assert_eq!(frame_reader.buf.len(), MAX_FRAME_BYTES);
    assert_eq!(frame_reader.buf.capacity(), MAX_FRAME_BYTES);
    assert!(frame_reader.buffered_len() <= MAX_FRAME_BYTES);
}

async fn expect_interleaved_close(
    reader: &mut ControlledReader,
    frame_reader: &mut FrameReader,
    closed_tx: &mpsc::UnboundedSender<(u32, bool)>,
    closed_rx: &mut mpsc::UnboundedReceiver<(u32, bool)>,
    stalled_rx: &mut mpsc::UnboundedReceiver<()>,
    peer_id: u32,
    notify_node: bool,
) {
    while stalled_rx.try_recv().is_ok() {}
    let (event, ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(
            next_ipc_event(reader, frame_reader, closed_rx, std::future::pending()),
            async {
                stalled_rx
                    .recv()
                    .await
                    .expect("reader should stall on partial frame");
                closed_tx.send((peer_id, notify_node)).unwrap();
            }
        )
    })
    .await
    .expect("interleaved close should complete promptly");

    match event {
        IpcEvent::PeerClosed(got_peer_id, got_notify) => {
            assert_eq!(got_peer_id, peer_id);
            assert_eq!(got_notify, notify_node);
        }
        IpcEvent::Shutdown => panic!("expected PeerClosed, got Shutdown"),
        IpcEvent::Frame(res) => panic!("expected PeerClosed, got frame result: {res:?}"),
    }
}

async fn expect_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    frame_reader: &mut FrameReader,
    closed_rx: &mut mpsc::UnboundedReceiver<(u32, bool)>,
) -> (u8, u32, Vec<u8>) {
    let event = tokio::time::timeout(
        Duration::from_secs(2),
        next_ipc_event(reader, frame_reader, closed_rx, std::future::pending()),
    )
    .await
    .expect("frame read should complete promptly");

    match event {
        IpcEvent::Frame(Ok(Some(frame))) => frame,
        IpcEvent::Frame(other) => panic!("expected complete frame, got {other:?}"),
        IpcEvent::PeerClosed(peer_id, notify) => {
            panic!("expected frame, got PeerClosed({peer_id}, {notify})")
        }
        IpcEvent::Shutdown => panic!("expected frame, got Shutdown"),
    }
}

async fn expect_eof<R: AsyncRead + Unpin>(
    reader: &mut R,
    frame_reader: &mut FrameReader,
    closed_rx: &mut mpsc::UnboundedReceiver<(u32, bool)>,
) {
    let event = tokio::time::timeout(
        Duration::from_secs(2),
        next_ipc_event(reader, frame_reader, closed_rx, std::future::pending()),
    )
    .await
    .expect("eof read should complete promptly");

    match event {
        IpcEvent::Frame(Ok(None)) => {}
        IpcEvent::Frame(other) => panic!("expected clean EOF, got {other:?}"),
        IpcEvent::PeerClosed(peer_id, notify) => {
            panic!("expected clean EOF, got PeerClosed({peer_id}, {notify})")
        }
        IpcEvent::Shutdown => panic!("expected clean EOF, got Shutdown"),
    }
}

async fn expect_frame_err<R: AsyncRead + Unpin>(
    reader: &mut R,
    frame_reader: &mut FrameReader,
    closed_rx: &mut mpsc::UnboundedReceiver<(u32, bool)>,
    expected_kind: io::ErrorKind,
) {
    let event = tokio::time::timeout(
        Duration::from_secs(2),
        next_ipc_event(reader, frame_reader, closed_rx, std::future::pending()),
    )
    .await
    .expect("frame error should surface promptly");

    match event {
        IpcEvent::Frame(Err(err)) => assert_eq!(err.kind(), expected_kind),
        IpcEvent::Frame(other) => panic!("expected error {expected_kind:?}, got {other:?}"),
        IpcEvent::PeerClosed(peer_id, notify) => {
            panic!("expected error {expected_kind:?}, got PeerClosed({peer_id}, {notify})")
        }
        IpcEvent::Shutdown => panic!("expected error {expected_kind:?}, got Shutdown"),
    }
}

#[tokio::test(flavor = "current_thread")]
async fn split_header_and_payload_preserved_across_interleaved_closures() {
    let (step_tx, mut reader, mut stalled_rx) = ControlledReader::new();
    let (closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
    let mut frame_reader = FrameReader::new();
    assert_bounded(&frame_reader);

    let payload1 = b"alpha-split-frame-payload".to_vec();
    let frame1 = encode_frame(OP_DC_DATA, 7, &payload1).unwrap();
    let frame2 = encode_frame(OP_CLOSE_PEER, 8, &[]).unwrap();
    let payload3 = br#"{"candidate":"cand-3"}"#.to_vec();
    let frame3 = encode_frame(OP_ADD_ICE, 9, &payload3).unwrap();

    // Split frame 1 header across 3 reads (3B, 4B, 2B + 5B payload) and payload across 2 more reads,
    // interrupting select! with a peer-close event after every partial chunk.
    step_tx.send(ReadStep::Chunk(frame1[..3].to_vec())).unwrap();
    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        101,
        true,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 3);
    assert_bounded(&frame_reader);

    step_tx
        .send(ReadStep::Chunk(frame1[3..7].to_vec()))
        .unwrap();
    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        102,
        false,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 7);

    step_tx
        .send(ReadStep::Chunk(frame1[7..14].to_vec()))
        .unwrap();
    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        103,
        true,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 14);

    step_tx
        .send(ReadStep::Chunk(frame1[14..24].to_vec()))
        .unwrap();
    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        104,
        false,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 24);

    step_tx
        .send(ReadStep::Chunk(frame1[24..].to_vec()))
        .unwrap();
    let got1 = expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await;
    assert_eq!(got1, (OP_DC_DATA, 7, payload1));
    assert_eq!(frame_reader.buffered_len(), 0);
    assert_bounded(&frame_reader);

    // Split a zero-length payload frame mid-header and interleave another closure.
    step_tx.send(ReadStep::Chunk(frame2[..5].to_vec())).unwrap();
    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        105,
        true,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 5);

    step_tx.send(ReadStep::Chunk(frame2[5..].to_vec())).unwrap();
    let got2 = expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await;
    assert_eq!(got2, (OP_CLOSE_PEER, 8, Vec::new()));
    assert_eq!(frame_reader.buffered_len(), 0);

    // Deliver frame 3 followed by clean EOF.
    step_tx.send(ReadStep::Chunk(frame3)).unwrap();
    step_tx.send(ReadStep::Eof).unwrap();
    let got3 = expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await;
    assert_eq!(got3, (OP_ADD_ICE, 9, payload3));
    expect_eof(&mut reader, &mut frame_reader, &mut closed_rx).await;
    assert_bounded(&frame_reader);
}

#[tokio::test(flavor = "current_thread")]
async fn coalesced_frames_preserve_closure_priority_without_duplicates() {
    let (step_tx, mut reader, mut stalled_rx) = ControlledReader::new();
    let (closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
    let mut frame_reader = FrameReader::new();

    let frame1 = encode_frame(OP_DC_DATA, 1, b"first").unwrap();
    let frame2 = encode_frame(OP_DC_DATA, 2, b"second-frame").unwrap();
    let frame3 = encode_frame(OP_DC_DATA, 3, b"third-after-close").unwrap();

    let mut coalesced = Vec::new();
    coalesced.extend_from_slice(&frame1);
    coalesced.extend_from_slice(&frame2);
    coalesced.extend_from_slice(&frame3[..6]);
    step_tx.send(ReadStep::Chunk(coalesced)).unwrap();

    let mut received = Vec::new();
    received.push(expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await);
    assert_eq!(frame_reader.buffered_len(), frame2.len() + 6);

    // Even with a complete frame2 already buffered in frame_reader, biased select! must
    // process pending peer closures immediately without dropping or duplicating frame2.
    closed_tx.send((201, true)).unwrap();
    closed_tx.send((202, false)).unwrap();

    let close1 = next_ipc_event(
        &mut reader,
        &mut frame_reader,
        &mut closed_rx,
        std::future::pending(),
    )
    .await;
    assert!(matches!(close1, IpcEvent::PeerClosed(201, true)));
    assert_eq!(frame_reader.buffered_len(), frame2.len() + 6);

    let close2 = next_ipc_event(
        &mut reader,
        &mut frame_reader,
        &mut closed_rx,
        std::future::pending(),
    )
    .await;
    assert!(matches!(close2, IpcEvent::PeerClosed(202, false)));
    assert_eq!(frame_reader.buffered_len(), frame2.len() + 6);

    // Frame 2 is delivered directly from the retained buffer once closures are drained.
    received.push(expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await);
    assert_eq!(frame_reader.buffered_len(), 6);

    // Frame 3's 6-byte prefix survives compaction and another interleaved closure.
    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        203,
        true,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 6);

    step_tx.send(ReadStep::Chunk(frame3[6..].to_vec())).unwrap();
    step_tx.send(ReadStep::Eof).unwrap();
    received.push(expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await);
    expect_eof(&mut reader, &mut frame_reader, &mut closed_rx).await;

    assert_eq!(
        received,
        vec![
            (OP_DC_DATA, 1, b"first".to_vec()),
            (OP_DC_DATA, 2, b"second-frame".to_vec()),
            (OP_DC_DATA, 3, b"third-after-close".to_vec()),
        ]
    );
    assert_bounded(&frame_reader);
}

#[tokio::test(flavor = "current_thread")]
async fn eof_handling_clean_boundary_vs_truncated_header_and_payload() {
    // Clean EOF on empty stream.
    {
        let (step_tx, mut reader, _stalled_rx) = ControlledReader::new();
        let (_closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
        let mut frame_reader = FrameReader::new();
        step_tx.send(ReadStep::Eof).unwrap();
        expect_eof(&mut reader, &mut frame_reader, &mut closed_rx).await;
    }

    // Truncated mid-header EOF after an interleaved closure.
    {
        let (step_tx, mut reader, mut stalled_rx) = ControlledReader::new();
        let (closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
        let mut frame_reader = FrameReader::new();
        let frame = encode_frame(OP_DC_DATA, 4, b"payload").unwrap();
        step_tx.send(ReadStep::Chunk(frame[..4].to_vec())).unwrap();
        expect_interleaved_close(
            &mut reader,
            &mut frame_reader,
            &closed_tx,
            &mut closed_rx,
            &mut stalled_rx,
            40,
            true,
        )
        .await;
        assert_eq!(frame_reader.buffered_len(), 4);

        step_tx.send(ReadStep::Eof).unwrap();
        expect_frame_err(
            &mut reader,
            &mut frame_reader,
            &mut closed_rx,
            io::ErrorKind::UnexpectedEof,
        )
        .await;
        assert_eq!(frame_reader.buffered_len(), 0);
    }

    // Truncated header-only EOF when payload length > 0.
    {
        let (step_tx, mut reader, _stalled_rx) = ControlledReader::new();
        let (_closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
        let mut frame_reader = FrameReader::new();
        let frame = encode_frame(OP_DC_DATA, 5, &[0x11; 8]).unwrap();
        step_tx
            .send(ReadStep::Chunk(frame[..FRAME_HEADER_BYTES].to_vec()))
            .unwrap();
        step_tx.send(ReadStep::Eof).unwrap();
        expect_frame_err(
            &mut reader,
            &mut frame_reader,
            &mut closed_rx,
            io::ErrorKind::UnexpectedEof,
        )
        .await;
        assert_eq!(frame_reader.buffered_len(), 0);
    }

    // Truncated mid-payload EOF after a preceding complete frame.
    {
        let (step_tx, mut reader, _stalled_rx) = ControlledReader::new();
        let (_closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
        let mut frame_reader = FrameReader::new();
        let full = encode_frame(OP_DC_DATA, 6, b"complete").unwrap();
        let truncated = encode_frame(OP_DC_DATA, 7, &[0x22; 16]).unwrap();
        let mut wire = Vec::new();
        wire.extend_from_slice(&full);
        wire.extend_from_slice(&truncated[..FRAME_HEADER_BYTES + 5]);
        step_tx.send(ReadStep::Chunk(wire)).unwrap();
        step_tx.send(ReadStep::Eof).unwrap();

        let got = expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await;
        assert_eq!(got, (OP_DC_DATA, 6, b"complete".to_vec()));
        expect_frame_err(
            &mut reader,
            &mut frame_reader,
            &mut closed_rx,
            io::ErrorKind::UnexpectedEof,
        )
        .await;
        assert_eq!(frame_reader.buffered_len(), 0);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn bounded_buffer_handles_max_frame_after_coalesced_prefix_and_rejects_oversized() {
    let (step_tx, mut reader, mut stalled_rx) = ControlledReader::new();
    let (closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
    let mut frame_reader = FrameReader::new();

    let small_payload = vec![0xaa; 20];
    let small_frame = encode_frame(OP_DC_DATA, 10, &small_payload).unwrap();
    let max_payload: Vec<u8> = (0..MAX_FRAME_PAYLOAD).map(|i| (i % 251) as u8).collect();
    let max_frame = encode_frame(OP_DC_DATA, 11, &max_payload).unwrap();

    // Deliver small_frame plus the prefix of max_frame that fills MAX_FRAME_BYTES exactly,
    // leaving the tail of max_frame to arrive after compaction and an interleaved closure.
    let split_at = MAX_FRAME_BYTES - small_frame.len();
    let mut first_batch = Vec::with_capacity(MAX_FRAME_BYTES);
    first_batch.extend_from_slice(&small_frame);
    first_batch.extend_from_slice(&max_frame[..split_at]);
    assert_eq!(first_batch.len(), MAX_FRAME_BYTES);

    step_tx.send(ReadStep::Chunk(first_batch)).unwrap();
    let got_small = expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await;
    assert_eq!(got_small, (OP_DC_DATA, 10, small_payload));
    assert_eq!(frame_reader.buffered_len(), split_at);
    assert_bounded(&frame_reader);

    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        301,
        true,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), split_at);
    assert_bounded(&frame_reader);

    step_tx
        .send(ReadStep::Chunk(max_frame[split_at..].to_vec()))
        .unwrap();
    let got_max = expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await;
    assert_eq!(got_max, (OP_DC_DATA, 11, max_payload));
    assert_eq!(frame_reader.buffered_len(), 0);
    assert_bounded(&frame_reader);

    // Oversized header must fail immediately upon completing the 9-byte header without waiting
    // for payload bytes or growing the read buffer.
    let mut bad_header = [0u8; FRAME_HEADER_BYTES];
    bad_header[..4].copy_from_slice(&((MAX_FRAME_PAYLOAD + 1) as u32).to_be_bytes());
    bad_header[4] = OP_DC_DATA;
    bad_header[5..9].copy_from_slice(&12u32.to_be_bytes());

    step_tx
        .send(ReadStep::Chunk(bad_header[..5].to_vec()))
        .unwrap();
    expect_interleaved_close(
        &mut reader,
        &mut frame_reader,
        &closed_tx,
        &mut closed_rx,
        &mut stalled_rx,
        302,
        false,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 5);

    step_tx
        .send(ReadStep::Chunk(bad_header[5..].to_vec()))
        .unwrap();
    expect_frame_err(
        &mut reader,
        &mut frame_reader,
        &mut closed_rx,
        io::ErrorKind::InvalidData,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 0);
    assert_bounded(&frame_reader);
}

#[tokio::test(flavor = "current_thread")]
async fn interrupted_read_preserves_partial_frame_and_fatal_error_resets() {
    let (step_tx, mut reader, _stalled_rx) = ControlledReader::new();
    let (_closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
    let mut frame_reader = FrameReader::new();

    let payload = b"survives-eintr".to_vec();
    let frame = encode_frame(OP_DC_DATA, 21, &payload).unwrap();

    step_tx.send(ReadStep::Chunk(frame[..5].to_vec())).unwrap();
    step_tx
        .send(ReadStep::Error(io::ErrorKind::Interrupted))
        .unwrap();
    step_tx.send(ReadStep::Chunk(frame[5..].to_vec())).unwrap();
    step_tx.send(ReadStep::Chunk(vec![0, 0, 0])).unwrap();
    step_tx
        .send(ReadStep::Error(io::ErrorKind::BrokenPipe))
        .unwrap();

    let got = expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await;
    assert_eq!(got, (OP_DC_DATA, 21, payload));

    expect_frame_err(
        &mut reader,
        &mut frame_reader,
        &mut closed_rx,
        io::ErrorKind::BrokenPipe,
    )
    .await;
    assert_eq!(frame_reader.buffered_len(), 0);
}

#[tokio::test(flavor = "current_thread")]
async fn shutdown_branch_preempts_partial_frame_promptly() {
    let (step_tx, mut reader, mut stalled_rx) = ControlledReader::new();
    let (_closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
    let shutdown = Notify::new();
    let mut frame_reader = FrameReader::new();

    step_tx.send(ReadStep::Chunk(vec![0, 0, 0])).unwrap();
    let (event, ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(
            next_ipc_event(
                &mut reader,
                &mut frame_reader,
                &mut closed_rx,
                shutdown.notified()
            ),
            async {
                stalled_rx
                    .recv()
                    .await
                    .expect("reader should stall on partial header");
                shutdown.notify_one();
            }
        )
    })
    .await
    .expect("shutdown should preempt partial read promptly");

    assert!(matches!(event, IpcEvent::Shutdown));
    assert_eq!(frame_reader.buffered_len(), 3);
}

#[tokio::test(flavor = "current_thread")]
async fn duplex_stream_split_frames_and_interleaved_closures_produce_no_duplicates() {
    let (mut writer, mut reader) = tokio::io::duplex(64);
    let (closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();
    let mut frame_reader = FrameReader::new();

    let frame1 = encode_frame(OP_DC_DATA, 11, b"hello-duplex-1").unwrap();
    let frame2 = encode_frame(OP_CLOSE_PEER, 12, &[]).unwrap();
    let frame3 = encode_frame(OP_ADD_ICE, 13, br#"{"candidate":"c"}"#).unwrap();

    // Write partial header (5 bytes), confirm select! suspends after reading it, then preempt
    // with a channel close.
    writer.write_all(&frame1[..5]).await.unwrap();
    {
        let fut = next_ipc_event(
            &mut reader,
            &mut frame_reader,
            &mut closed_rx,
            std::future::pending(),
        );
        tokio::pin!(fut);
        let first_poll = std::future::poll_fn(|cx| Poll::Ready(fut.as_mut().poll(cx))).await;
        assert!(first_poll.is_pending());
        closed_tx.send((401, true)).unwrap();
        let event = fut.await;
        assert!(matches!(event, IpcEvent::PeerClosed(401, true)));
    }
    assert_eq!(frame_reader.buffered_len(), 5);

    // Write remaining header bytes plus 3 bytes of payload, suspend again, preempt with close.
    writer.write_all(&frame1[5..12]).await.unwrap();
    {
        let fut = next_ipc_event(
            &mut reader,
            &mut frame_reader,
            &mut closed_rx,
            std::future::pending(),
        );
        tokio::pin!(fut);
        let first_poll = std::future::poll_fn(|cx| Poll::Ready(fut.as_mut().poll(cx))).await;
        assert!(first_poll.is_pending());
        closed_tx.send((402, false)).unwrap();
        let event = fut.await;
        assert!(matches!(event, IpcEvent::PeerClosed(402, false)));
    }
    assert_eq!(frame_reader.buffered_len(), 12);

    // Write the rest of frame 1, all of zero-payload frame 2, and a 4-byte prefix of frame 3.
    let mut combined = Vec::new();
    combined.extend_from_slice(&frame1[12..]);
    combined.extend_from_slice(&frame2);
    combined.extend_from_slice(&frame3[..4]);
    writer.write_all(&combined).await.unwrap();

    let mut received = Vec::new();
    received.push(expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await);
    received.push(expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await);

    // Frame 3's 4-byte prefix stays retained across another close preemption.
    {
        let fut = next_ipc_event(
            &mut reader,
            &mut frame_reader,
            &mut closed_rx,
            std::future::pending(),
        );
        tokio::pin!(fut);
        let first_poll = std::future::poll_fn(|cx| Poll::Ready(fut.as_mut().poll(cx))).await;
        assert!(first_poll.is_pending());
        closed_tx.send((403, true)).unwrap();
        let event = fut.await;
        assert!(matches!(event, IpcEvent::PeerClosed(403, true)));
    }
    assert_eq!(frame_reader.buffered_len(), 4);

    // Finish frame 3 and close the writer to trigger clean EOF.
    writer.write_all(&frame3[4..]).await.unwrap();
    drop(writer);

    received.push(expect_frame(&mut reader, &mut frame_reader, &mut closed_rx).await);
    expect_eof(&mut reader, &mut frame_reader, &mut closed_rx).await;

    assert_eq!(
        received,
        vec![
            (OP_DC_DATA, 11, b"hello-duplex-1".to_vec()),
            (OP_CLOSE_PEER, 12, Vec::new()),
            (OP_ADD_ICE, 13, br#"{"candidate":"c"}"#.to_vec()),
        ]
    );
    assert_bounded(&frame_reader);
}
