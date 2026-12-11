package store

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/atticplaygroup/paid-services/infrastructure/pkg/middleware"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"github.com/ipfs/boxo/ipld/merkledag"
	"github.com/ipfs/go-cid"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/lifecycle"
	"github.com/ory/dockertest/v3"
	"github.com/ory/dockertest/v3/docker"
)

// Exercise the real S3 backend, including tagging that the in-memory fake omits.
func TestSeaweedFSS3(t *testing.T) {
	pool, err := dockertest.NewPool("")
	if err != nil {
		t.Fatal(err)
	}
	pool.MaxWait = 90 * time.Second
	const repository = "chrislusf/seaweedfs"
	const digest = "sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d"
	const tag = "4.48@" + digest
	// RunWithOptions treats Tag as a pull tag, which cannot contain @digest.
	// Pull by digest first so its image lookup succeeds on a fresh runner.
	if _, err := pool.Client.InspectImage(repository + ":" + tag); err != nil {
		if err := pool.Client.PullImage(docker.PullImageOptions{
			Repository: repository,
			Tag:        digest,
		}, docker.AuthConfiguration{}); err != nil {
			t.Fatalf("pull pinned SeaweedFS image: %v", err)
		}
	}
	resource, err := pool.RunWithOptions(&dockertest.RunOptions{
		Repository: repository,
		Tag:        tag,
		// Write fixture configuration inside the container: Docker-in-Docker runners
		// cannot bind-mount a temporary path from the runner container.
		Entrypoint:   []string{"sh", "-c"},
		Cmd:          []string{`printf '%s' '{"identities":[{"name":"test","credentials":[{"accessKey":"test","secretKey":"testtest"}],"actions":["Admin","Read","Write","List","Tagging"]}]}' > /tmp/s3.json; exec /entrypoint.sh mini -dir=/data -s3.port=9000 -s3.config=/tmp/s3.json -webdav=false -master.telemetry=false`},
		ExposedPorts: []string{"9000/tcp", "23646/tcp"},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := pool.Purge(resource); err != nil {
			t.Logf("purge SeaweedFS: %v", err)
		}
	})
	store := NewS3Store(NewS3Config("localhost:"+resource.GetPort("9000/tcp"), "test", "testtest", "kv-test", true))
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if err := pool.Retry(func() error { return store.EnsureBucket(ctx) }); err != nil {
		t.Fatalf("SeaweedFS did not become ready: %v", err)
	}
	testIKvStore(t, store)
	ctx = middleware.WithMeter(ctx, middleware.NewMeter("s3-contract"))
	t.Run("retainSharedDAG", func(t *testing.T) {
		leaf := merkledag.NewRawNode([]byte("shared leaf"))
		left := merkledag.NodeWithData([]byte("left"))
		right := merkledag.NodeWithData([]byte("right"))
		for _, parent := range []*merkledag.ProtoNode{left, right} {
			if err := parent.AddNodeLink("shared", leaf); err != nil {
				t.Fatal(err)
			}
		}
		root := new(merkledag.ProtoNode)
		for name, node := range map[string]*merkledag.ProtoNode{"left": left, "right": right} {
			if err := root.AddNodeLink(name, node); err != nil {
				t.Fatal(err)
			}
		}
		rootID := cid.NewCidV1(cid.DagProtobuf, root.Cid().Hash())
		rootKey := utils.FormatProtectedName(PublicUserName, rootID.String())
		leafKey := utils.FormatProtectedName(PublicUserName, leaf.Cid().String())
		leftKey := utils.FormatProtectedName(PublicUserName, cid.NewCidV1(cid.DagProtobuf, left.Cid().Hash()).String())
		rightKey := utils.FormatProtectedName(PublicUserName, cid.NewCidV1(cid.DagProtobuf, right.Cid().Hash()).String())
		if err := store.Put(ctx, rootKey, root.RawData(), 3*RetentionUnit); err != nil {
			t.Fatal(err)
		}
		if err := store.Put(ctx, leftKey, left.RawData(), RetentionUnit); err != nil {
			t.Fatal(err)
		}
		if err := store.Put(ctx, rightKey, right.RawData(), 3*RetentionUnit); err != nil {
			t.Fatal(err)
		}
		protected := NewProtectedKvStore(store, NewMemStore())
		if _, err := protected.RetainBlobDAG(ctx, rootID, time.Now().Add(time.Hour)); err == nil {
			t.Fatal("missing descendant should fail retention")
		}
		if err := store.Put(ctx, leafKey, leaf.RawData(), RetentionUnit); err != nil {
			t.Fatal(err)
		}
		keys := []string{rootKey, leftKey, rightKey, leafKey}
		before, err := store.Stat(ctx, keys...)
		if err != nil || len(before) != len(keys) {
			t.Fatalf("initial stats: %v, %v", before, err)
		}
		minimum := before[3].ExpiresAt.Add(time.Hour)
		meter := middleware.NewMeter("retention-request")
		expiry, err := protected.RetainBlobDAG(middleware.WithMeter(ctx, meter), rootID, minimum)
		if err != nil {
			t.Fatalf("retain DAG: %v", err)
		}
		after, err := store.Stat(ctx, keys...)
		if err != nil || len(after) != len(keys) {
			t.Fatalf("final stats: %v, %v", after, err)
		}
		var earliest time.Time
		var charge int64
		for i := range after {
			if after[i].ExpiresAt.Before(minimum) {
				t.Fatalf("%s expires before minimum", keys[i])
			}
			if earliest.IsZero() || after[i].ExpiresAt.Before(earliest) {
				earliest = after[i].ExpiresAt
			}
			if i == 0 || i == 2 {
				if !after[i].ExpiresAt.Equal(before[i].ExpiresAt) {
					t.Fatalf("already retained block %s changed", keys[i])
				}
			} else {
				if got := after[i].ExpiresAt.Sub(before[i].ExpiresAt); got != RetentionUnit {
					t.Fatalf("%s extension = %v", keys[i], got)
				}
				charge += before[i].Size * int64(after[i].ExpiresAt.Sub(before[i].ExpiresAt)/time.Second)
			}
		}
		if !expiry.Equal(earliest) {
			t.Fatalf("deadline = %v, want earliest actual expiry %v", expiry, earliest)
		}
		if got, want := meter.Meter.GetStorageByteSeconds(), charge; got != want {
			t.Fatalf("billed storage byte-seconds = %d, want %d", got, want)
		}
		repeat := middleware.NewMeter("repeat-retention")
		if _, err := protected.RetainBlobDAG(middleware.WithMeter(ctx, repeat), rootID, minimum); err != nil {
			t.Fatal(err)
		}
		if got := repeat.Meter.GetStorageByteSeconds(); got != 0 {
			t.Fatalf("repeated retention charged %d", got)
		}
	})
	t.Run("retentionTags", func(t *testing.T) {
		const key = "tagged-object"
		if err := store.Put(ctx, key, []byte("tagged"), RetentionUnit); err != nil {
			t.Fatal(err)
		}
		if err := store.ExtendTtl(ctx, key, RetentionUnit); err != nil {
			t.Fatal(err)
		}
		tags, err := store.Client.GetObjectTagging(ctx, store.Bucket, key, minio.GetObjectTaggingOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if got := tags.ToMap()[tagRetention]; got != "20" {
			t.Fatalf("retention=%q, want 20", got)
		}
		ttl, err := store.GetTtl(ctx, key)
		if err != nil || ttl == nil || *ttl < 19*24*time.Hour || *ttl > 20*24*time.Hour {
			t.Fatalf("TTL=%v, error=%v", ttl, err)
		}
	})
	t.Run("tagFilteredExpiration", func(t *testing.T) {
		config := &lifecycle.Configuration{Rules: []lifecycle.Rule{
			{ID: "expire-ten", Status: "Enabled", RuleFilter: lifecycle.Filter{Tag: lifecycle.Tag{Key: tagRetention, Value: "10"}}, Expiration: lifecycle.Expiration{Date: lifecycle.ExpirationDate{Time: time.Now().Add(-24 * time.Hour).UTC().Truncate(24 * time.Hour)}}},
			{ID: "keep-twenty", Status: "Enabled", RuleFilter: lifecycle.Filter{Tag: lifecycle.Tag{Key: tagRetention, Value: "20"}}, Expiration: lifecycle.Expiration{Date: lifecycle.ExpirationDate{Time: time.Now().Add(20 * 24 * time.Hour).UTC().Truncate(24 * time.Hour)}}},
		}}
		if err := store.Client.SetBucketLifecycle(ctx, store.Bucket, config); err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{"expire-me", "extended"} {
			if err := store.Put(ctx, key, []byte(key), RetentionUnit); err != nil {
				t.Fatal(err)
			}
		}
		if err := store.Put(ctx, "untagged", []byte("keep"), 0); err != nil {
			t.Fatal(err)
		}
		if err := store.ExtendTtl(ctx, "extended", RetentionUnit); err != nil {
			t.Fatal(err)
		}
		// Trigger the provider's native scheduler; no application deletion scan.
		adminURL := "http://localhost:" + resource.GetPort("23646/tcp")
		httpClient := &http.Client{Timeout: 40 * time.Second}
		if err := pool.Retry(func() error {
			req, _ := http.NewRequestWithContext(ctx, "GET", adminURL+"/api/plugin/scheduler-states", nil)
			resp, err := httpClient.Do(req)
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			data, err := io.ReadAll(resp.Body)
			if err != nil {
				return err
			}
			if resp.StatusCode != 200 || !bytes.Contains(data, []byte("s3_lifecycle")) {
				return fmt.Errorf("native lifecycle scheduler not ready")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		req, _ := http.NewRequestWithContext(ctx, "POST", adminURL+"/api/plugin/job-types/s3_lifecycle/run", strings.NewReader(`{"timeout_seconds":30}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := httpClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var result map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != 200 || result["error_count"] != float64(0) {
			t.Fatalf("native lifecycle dispatch: %v", result)
		}
		if err := pool.Retry(func() error {
			_, err := store.Client.StatObject(ctx, store.Bucket, "expire-me", minio.StatObjectOptions{})
			if minio.ToErrorResponse(err).StatusCode == 404 {
				return nil
			}
			return fmt.Errorf("tagged object still exists: %v", err)
		}); err != nil {
			t.Fatalf("expiration: %v; native dispatch=%v", err, result)
		}
		for _, key := range []string{"extended", "untagged"} {
			if _, err := store.Client.StatObject(ctx, store.Bucket, key, minio.StatObjectOptions{}); err != nil {
				t.Fatalf("%s should survive: %v", key, err)
			}
		}
	})
	t.Run("unknownLengthStream", func(t *testing.T) {
		payload := strings.Repeat("streamed-bytes", 1024)
		reader := io.LimitReader(strings.NewReader(payload), int64(len(payload)))
		if err := store.PutStream(ctx, "unknown-length", reader, 0); err != nil {
			t.Fatal(err)
		}
		got, err := store.Get(ctx, "unknown-length")
		if err != nil || !bytes.Equal(got, []byte(payload)) {
			t.Fatalf("stream content differs: size=%d, error=%v", len(got), err)
		}
	})
}
