---
title: "Mail server disk read and write metrics"
description: "Prometheus metrics for the disk use of the yarilo mail server: bytes and operations of each process, and time and bytes of each storage operation by driver."
---

# Disk read and write metrics

Each yarilo component gives two sets of disk metrics on its `/metrics` port:

- The metrics of the process show the reads and writes that the kernel counts for the process.
- The metrics of the storage operations show the time and the bytes of each operation that a mailbox driver does.

Use the metrics of the process to find how much a component uses the disk. Use the metrics of the storage operations to find the operations that take the most time.

## Process metrics

The component reads these values from the kernel when Prometheus collects the metrics. The storage code does not count them.

| Metric | Linux | FreeBSD |
|:---|:---|:---|
| `yarilo_process_disk_read_bytes_total` | `read_bytes` in `/proc/self/io` | not available |
| `yarilo_process_disk_write_bytes_total` | `write_bytes` in `/proc/self/io` | not available |
| `yarilo_process_read_ops_total` | `syscr` in `/proc/self/io` | `ru_inblock` |
| `yarilo_process_write_ops_total` | `syscw` in `/proc/self/io` | `ru_oublock` |

On Linux, the byte counters show the bytes that went to the storage device or came from it. A read that the page cache supplies is not in `yarilo_process_disk_read_bytes_total`.

On Linux, the operation counters show the read and write system calls of the process. They include the system calls on network sockets, thus they are not a count of disk operations. To find how much a component uses the disk, use the byte counters.

The FreeBSD kernel counts blocks and not bytes. Thus, on FreeBSD the component gives only the two operation counters. Each one is a count of the block reads or block writes of the file system.

## Storage operation metrics

Each mailbox driver gives two metrics for its storage operations:

| Metric | Type |
|:---|:---|
| `mailbox_io_seconds` | histogram |
| `mailbox_io_bytes_total` | counter |

The two metrics have the labels `driver` and `op`. The value of `driver` is `maildir`, `sdbox` or `mdbox`. There is no label for the user or for the folder.

The value of `op` is one of these operations:

| `op` | Operation | Bytes |
|:---|:---|:---|
| `body_read` | Read of a message body for a client | yes |
| `message_write` | Write of a new message to its file | yes |
| `fsync` | Sync of a file or a directory to the storage device | no |
| `index_journal_write` | Write to the index journal of a folder | yes |

### Message body reads

The time of `body_read` starts when the driver opens the message. It includes the time in each read of the body, from the start of the body or from a position in it. It does not include the time that the client connection uses between two reads.

The component records one `body_read` when the message body closes. The bytes are the bytes that the reader got from the body.

### Message writes

The time of `message_write` is the time of the writes to the message file. In `maildir`, the time that the driver uses to read the message that it receives is not in it.

In `sdbox` and `mdbox`, the bytes include the header and the trailer of the dbox record. Thus, one message adds more bytes than its size.

### Syncs

Each `fsync` is one sync of a file or a directory. The syncs of the message files, of the `mdbox` map and of the folder index journal are in it.

The `fsync` operation has no byte counter.

## Queries

Get the disk write rate of each component in bytes per second:

```promql
sum by (job) (rate(yarilo_process_disk_write_bytes_total[5m]))
```

Get the 99th percentile of the sync time for each driver:

```promql
histogram_quantile(0.99, sum by (driver, le) (rate(mailbox_io_seconds_bucket{op="fsync"}[5m])))
```

Get the bytes of message bodies that each driver reads in one second:

```promql
sum by (driver) (rate(mailbox_io_bytes_total{op="body_read"}[5m]))
```
