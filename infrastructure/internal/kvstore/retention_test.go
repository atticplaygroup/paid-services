package kvstore

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/kvstore/store"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/certjws"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/middleware"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/kvstore/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/kvstore/v1/kvstoreconnect"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"github.com/ipfs/boxo/ipld/merkledag"
	"github.com/ipfs/go-cid"
	"google.golang.org/protobuf/types/known/durationpb"
)

func TestRetainDAGReceiptOverHTTP(t *testing.T) {
	ctx := middleware.WithMeter(context.Background(), middleware.NewMeter("proposer"))
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	certificate := &x509.Certificate{SerialNumber: big.NewInt(2), KeyUsage: x509.KeyUsageDigitalSignature, NotBefore: ca.NotBefore, NotAfter: ca.NotAfter}
	der, err := x509.CreateCertificate(rand.Reader, certificate, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	chain := append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})...)
	if err := os.WriteFile(certFile, chain, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0600); err != nil {
		t.Fatal(err)
	}
	signer, err := loadRetentionSigner(certFile, keyFile, `["https://storage.example"]`)
	if err != nil {
		t.Fatal(err)
	}
	blobs := store.NewProtectedKvStore(store.NewMemStore(), store.NewMemStore())
	root := merkledag.NodeWithData([]byte("root"))
	rootCID := cid.NewCidV1(cid.DagProtobuf, root.Cid().Hash()).String()
	if _, err := blobs.Put(ctx, &pb.ValueMetadata{AuthorizationMode: pb.AuthorizationMode_AUTHORIZATION_MODE_CONTENT_ADDRESSED, Codec: pb.Codec_CODEC_DAG_PB}, rootCID, root.RawData(), 2*time.Hour); err != nil {
		t.Fatal(err)
	}
	_, handler := kvstoreconnect.NewMeteredStorageServiceHandler(&Server{s3Store: blobs, retentionSigner: signer})
	listener := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestContext := middleware.WithSession(r.Context(), &middleware.Session{UserId: "proposer"})
		handler.ServeHTTP(w, r.WithContext(middleware.WithMeter(requestContext, middleware.NewMeter("proposer"))))
	}))
	defer listener.Close()
	client := kvstoreconnect.NewMeteredStorageServiceClient(listener.Client(), listener.URL)
	reply, err := client.RetainDAG(ctx, connect.NewRequest(&pb.RetainDAGRequest{
		RootCid: rootCID, StorageBackend: pb.StorageBackend_STORAGE_BACKEND_BLOB_STORAGE, MinimumRetention: durationpb.New(time.Hour),
	}))
	if err != nil {
		t.Fatal(err)
	}
	provider, err := utils.FormatPrincipal(&caKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := certjws.Verify(reply.Msg.Receipt, provider.String())
	if err != nil {
		t.Fatal(err)
	}
	var claim retentionClaim
	if err := json.Unmarshal(payload, &claim); err != nil {
		t.Fatal(err)
	}
	if claim.RootCID != rootCID || claim.ServingPolicy != "all_served_and_here" || len(claim.Origins) != 1 || claim.Origins[0] != "https://storage.example" || claim.ValidUntil.Before(time.Now().Add(time.Hour)) {
		t.Fatalf("unexpected receipt: %+v", claim)
	}
}
