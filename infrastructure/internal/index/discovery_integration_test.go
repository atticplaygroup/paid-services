package index

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	indexdb "github.com/atticplaygroup/paid-services/infrastructure/internal/index/db"
	queries "github.com/atticplaygroup/paid-services/infrastructure/internal/index/db/sqlc"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/certjws"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/index/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/index/v1/indexconnect"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	_ "github.com/go-sql-driver/mysql"
	"github.com/ipfs/boxo/ipld/merkledag"
	"github.com/ipfs/go-cid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func discoveryTestSigner(t *testing.T) (string, *certjws.Signer) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	ca := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, ca, ca, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := certjws.NewSigner(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))
	if err != nil {
		t.Fatal(err)
	}
	principal, err := utils.FormatPrincipal(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return principal.String(), signer
}

func signDiscoveryTest(t *testing.T, signer *certjws.Signer, payload any) string {
	t.Helper()
	message, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	signature, err := signer.Sign(message)
	if err != nil {
		t.Fatal(err)
	}
	return signature
}

func TestDiscoveryWritesToMySQL(t *testing.T) {
	dsn := os.Getenv("PAID_DISCOVERY_MYSQL_DSN")
	if dsn == "" {
		t.Skip("set PAID_DISCOVERY_MYSQL_DSN to a disposable MySQL database")
	}
	database, err := sql.Open("mysql", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	for _, statement := range indexdb.DiscoverySchemaStatements() {
		if _, err := database.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := database.ExecContext(ctx, indexdb.Schema); err != nil {
		t.Fatal(err)
	}
	scoring := &pb.Functionality{
		Behavior: &pb.Behavior{Maintainer: "demo", Name: "score", Tag: "1"},
		Variant:  &pb.Variant{Maintainer: "demo", Name: "ingress-time", Tag: "1"},
	}
	path, handler := NewHandler(&Server{Queries: queries.New(database), Scorers: []Scorer{{
		Functionality: scoring, Score: func(_ *pb.Provider, ingressTime int64) float64 { return float64(ingressTime) },
	}}})
	mux := http.NewServeMux()
	mux.Handle(path, handler)
	mux.Handle("/v1/discovery/", NewDiscoveryHandler(database))
	server := httptest.NewServer(mux)
	defer server.Close()
	publish := func(path, signature string, expected int) {
		t.Helper()
		data, err := json.Marshal(map[string]string{"signature": signature})
		if err != nil {
			t.Fatal(err)
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+path, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-User-Id", "separate-metered-identity")
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var output bytes.Buffer
		_, _ = output.ReadFrom(response.Body)
		if response.StatusCode != expected {
			t.Fatalf("%s returned %d: %s", path, response.StatusCode, &output)
		}
	}
	provider, providerKey := discoveryTestSigner(t)
	proposer, proposerKey := discoveryTestSigner(t)
	other, otherKey := discoveryTestSigner(t)
	now := time.Now().UTC()
	indexTerms := discoveryTerms{CoinType: "sui", CoinEnvironment: "devnet", Origins: []string{"https://kv-index.example"}, ExpireTime: now.Add(5 * time.Minute)}
	indexRow := metaAdvertisement{
		discoveryTerms: indexTerms, Version: "paid.index.discovery.v1", FunctionalityBehaviorID: strings.Repeat("a", 64),
		FunctionalityBehaviorVersion: "1", IndexBehaviorID: strings.Repeat("a", 64), IndexBehaviorVersion: "1", Provider: provider,
	}
	publish(MetaAdvertisementPath, signDiscoveryTest(t, providerKey, indexRow), 200)
	indexRow.ReadPrice = 2
	publish(MetaAdvertisementPath, signDiscoveryTest(t, providerKey, indexRow), 200)
	publish(MetaAdvertisementPath, signDiscoveryTest(t, otherKey, indexRow), 400)
	var indexOrigin string
	var price int64
	if err := database.QueryRowContext(ctx, "SELECT JSON_UNQUOTE(JSON_EXTRACT(origins, '$[0]')), read_price FROM index_advertisements WHERE index_provider_principal = ?", provider).Scan(&indexOrigin, &price); err != nil || indexOrigin != indexTerms.Origins[0] || price != 2 {
		t.Fatalf("index readback: origin=%s price=%d err=%v", indexOrigin, price, err)
	}
	root := merkledag.NodeWithData([]byte("collection"))
	rootCID := cid.NewCidV1(cid.DagProtobuf, root.Cid().Hash()).String()
	validUntil := now.Add(time.Hour)
	storageOrigins := []string{"https://storage.example"}
	receipt := signDiscoveryTest(t, providerKey, map[string]any{
		"version": "paid.kvstore.retention.v1", "cid": rootCID, "serving_policy": "all_served_and_here",
		"origins": storageOrigins, "min_valid_until": validUntil,
	})
	row := collectionAdvertisement{
		discoveryTerms: discoveryTerms{CoinType: "sui", CoinEnvironment: "devnet", Origins: storageOrigins, ExpireTime: now.Add(5 * time.Minute)},
		Version:        "paid.kvstore.discovery.v1", BehaviorID: strings.Repeat("b", 64), BehaviorVersion: "1",
		Provider: provider, Proposer: proposer, Receipt: receipt, CID: rootCID, ServingPolicy: "all_served_and_here", ValidUntil: validUntil,
	}
	publish(CollectionAdvertisementPath, signDiscoveryTest(t, proposerKey, row), 200)
	publish(CollectionAdvertisementPath, signDiscoveryTest(t, otherKey, row), 400)
	row.ReadPrice = 2
	publish(CollectionAdvertisementPath, signDiscoveryTest(t, proposerKey, row), 200)
	for _, tc := range []struct {
		name string
		edit func(*collectionAdvertisement)
	}{
		{"expired advertisement", func(candidate *collectionAdvertisement) { candidate.ExpireTime = now.Add(-time.Second) }},
		{"unsupported environment", func(candidate *collectionAdvertisement) { candidate.CoinEnvironment = "unknown" }},
		{"receipt signed by another provider", func(candidate *collectionAdvertisement) {
			candidate.Receipt = signDiscoveryTest(t, otherKey, map[string]any{
				"version": "paid.kvstore.retention.v1", "cid": rootCID, "serving_policy": "all_served_and_here",
				"origins": storageOrigins, "min_valid_until": validUntil,
			})
		}},
		{"receipt does not cover origin", func(candidate *collectionAdvertisement) {
			candidate.Origins = []string{"https://other-storage.example"}
		}},
		{"receipt does not cover root", func(candidate *collectionAdvertisement) {
			otherRoot := merkledag.NodeWithData([]byte("another collection"))
			candidate.CID = cid.NewCidV1(cid.DagProtobuf, otherRoot.Cid().Hash()).String()
		}},
		{"malformed receipt", func(candidate *collectionAdvertisement) { candidate.Receipt = "invalid.receipt.value" }},
	} {
		t.Logf("reject %s", tc.name)
		candidate := row
		candidate.ReadPrice = 99
		tc.edit(&candidate)
		publish(CollectionAdvertisementPath, signDiscoveryTest(t, proposerKey, candidate), http.StatusBadRequest)
	}
	var storedPrice int64
	var storedReceipt, storedOrigin string
	if err := database.QueryRowContext(ctx, `SELECT read_price, provider_receipts, JSON_UNQUOTE(JSON_EXTRACT(origins, '$[0]'))
		FROM kvstore_advertisements WHERE cid = ? AND provider_principal = ? AND proposer_principal = ?`, rootCID, provider, proposer).Scan(&storedPrice, &storedReceipt, &storedOrigin); err != nil || storedPrice != 2 || storedReceipt != receipt || storedOrigin != storageOrigins[0] {
		t.Fatalf("rejected writes changed the valid endorsement: price=%d origin=%q err=%v", storedPrice, storedOrigin, err)
	}
	row.Proposer = other
	publish(CollectionAdvertisementPath, signDiscoveryTest(t, otherKey, row), 200)
	row.ValidUntil = validUntil.Add(time.Second)
	publish(CollectionAdvertisementPath, signDiscoveryTest(t, otherKey, row), 400)
	var count int
	if err := database.QueryRowContext(ctx, "SELECT COUNT(*) FROM kvstore_advertisements WHERE cid = ? AND provider_principal = ?", rootCID, provider).Scan(&count); err != nil || count != 2 {
		t.Fatalf("collection endorsements: count=%d err=%v", count, err)
	}
	functionality := &pb.Functionality{
		Behavior: &pb.Behavior{Maintainer: proposer, Name: "echo", Tag: "1"},
		Variant:  &pb.Variant{Maintainer: proposer, Name: "public-echo", Tag: "1"},
	}
	advertisement, err := protojson.Marshal(&pb.ProviderAdvertisement{
		Functionality: functionality,
		Providers: []*pb.Provider{{
			Origin: "https://echo.example", Principal: provider, Price: 1, CoinType: 1, CoinEnvironment: 2,
			UpdateTime: timestamppb.New(now), ExpireTime: timestamppb.New(now.Add(time.Hour)),
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	serviceRow := map[string]any{"version": "paid.provider.discovery.v1", "publisher_principal": proposer, "advertisement": json.RawMessage(advertisement)}
	publish(ServiceAdvertisementPath, signDiscoveryTest(t, proposerKey, serviceRow), 200)
	publish(ServiceAdvertisementPath, signDiscoveryTest(t, otherKey, serviceRow), 400)
	client := indexconnect.NewIndexServiceClient(server.Client(), server.URL)
	request := connect.NewRequest(&pb.SearchProviderRequest{Functionality: functionality, ProviderScorings: []*pb.Functionality{scoring}})
	request.Header().Set("X-User-Id", "separate-metered-identity")
	request.Header().Set("X-Request-Id", "service-discovery")
	response, err := client.SearchProvider(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	ads := response.Msg.GetProviderAdvertisements()
	if len(ads) != 1 || ads[0].GetProviders()[0].GetOrigin() != "https://echo.example" {
		t.Fatalf("unexpected service discovery response: %v", ads)
	}
}
