package store

import (
	"context"
	"fmt"
	"math"
	"time"

	"github.com/atticplaygroup/paid-services/infrastructure/pkg/middleware"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"github.com/ipfs/boxo/ipld/merkledag"
	"github.com/ipfs/go-cid"
)

// RetainBlobDAG extends an S3-backed public CAS collection and returns its
// earliest verified expiry. The caller supplies an absolute minimum deadline.
func (s *ProtectedKvStore) RetainBlobDAG(ctx context.Context, root cid.Cid, minimum time.Time) (time.Time, error) {
	if root.Type() != cid.DagProtobuf {
		return time.Time{}, fmt.Errorf("root must use the DAG-PB codec")
	}
	usage, err := middleware.MeterFromContext(ctx)
	if err != nil {
		return time.Time{}, err
	}
	seen := make(map[string]struct{})
	pending := []cid.Cid{root}
	var earliest time.Time
	for len(pending) > 0 {
		if err := ctx.Err(); err != nil {
			return time.Time{}, err
		}
		block := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		id := cid.NewCidV1(block.Type(), block.Hash()).String()
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		switch block.Type() {
		case cid.DagProtobuf, cid.Raw:
		default:
			return time.Time{}, fmt.Errorf("unsupported block codec for %s", id)
		}
		key := utils.FormatProtectedName(PublicUserName, id)
		before, expiry, err := s.blobExpiry(ctx, key)
		if err != nil {
			return time.Time{}, err
		}
		if !expiry.IsZero() && expiry.Before(minimum) {
			extension, err := roundRetentionExtension(minimum.Sub(expiry))
			if err != nil {
				return time.Time{}, err
			}
			if err := s.store.ExtendTtl(ctx, key, extension); err != nil {
				return time.Time{}, fmt.Errorf("extend %s: %w", id, err)
			}
			_, actual, err := s.blobExpiry(ctx, key)
			if err != nil {
				return time.Time{}, err
			}
			if seconds := int64(actual.Sub(expiry) / time.Second); !actual.IsZero() && seconds > 0 {
				usage.IncrStorageByteSeconds(before.Size * seconds)
			}
			expiry = actual
			if !expiry.IsZero() && expiry.Before(minimum) {
				return time.Time{}, fmt.Errorf("block %s expires at %s before requested deadline %s", id, expiry, minimum)
			}
		}
		if !expiry.IsZero() && (earliest.IsZero() || expiry.Before(earliest)) {
			earliest = expiry
		}
		if block.Type() == cid.DagProtobuf {
			data, err := s.store.Get(ctx, key)
			if err != nil {
				return time.Time{}, fmt.Errorf("read DAG-PB block %s: %w", id, err)
			}
			node, err := merkledag.DecodeProtobuf(data)
			if err != nil {
				return time.Time{}, fmt.Errorf("decode DAG-PB block %s: %w", id, err)
			}
			for _, link := range node.Links() {
				pending = append(pending, link.Cid)
			}
		}
	}
	if earliest.IsZero() {
		earliest = minimum
	}
	return earliest, nil
}

// S3 tags use whole ten-day units and ExtendTtl rounds down. Round up so the
// backend cannot fall short of the requested minimum.
func roundRetentionExtension(extension time.Duration) (time.Duration, error) {
	if remainder := extension % RetentionUnit; remainder != 0 {
		rounding := RetentionUnit - remainder
		if extension > time.Duration(math.MaxInt64)-rounding {
			return 0, fmt.Errorf("retention extension exceeds supported duration")
		}
		extension += rounding
	}
	return extension, nil
}

func (s *ProtectedKvStore) blobExpiry(ctx context.Context, key string) (StatResult, time.Time, error) {
	observedAt := time.Now()
	stats, err := s.store.Stat(ctx, key)
	if err != nil {
		return StatResult{}, time.Time{}, err
	}
	if len(stats) != 1 || !stats[0].Exists {
		return StatResult{}, time.Time{}, fmt.Errorf("block %s is missing", key)
	}
	stat := stats[0]
	if !stat.ExpiresAt.IsZero() {
		return stat, stat.ExpiresAt, nil
	}
	if stat.Ttl == -1 {
		return stat, time.Time{}, nil
	}
	return stat, observedAt.Add(stat.Ttl), nil
}
