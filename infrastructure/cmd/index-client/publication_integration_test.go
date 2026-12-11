package main

import (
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
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/index"
	indexdb "github.com/atticplaygroup/paid-services/infrastructure/internal/index/db"
	queries "github.com/atticplaygroup/paid-services/infrastructure/internal/index/db/sqlc"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/certjws"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/index/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/index/v1/indexconnect"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	_ "github.com/go-sql-driver/mysql"
	"google.golang.org/protobuf/encoding/protojson"
)

func TestPricePublicationToIndex(t *testing.T) {
	dsn := os.Getenv("PAID_DISCOVERY_MYSQL_DSN")
	if dsn == "" {
		t.Skip("set PAID_DISCOVERY_MYSQL_DSN to a disposable MySQL database")
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for _, statement := range append(indexdb.DiscoverySchemaStatements(), indexdb.Schema) {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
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
	functionality := &pb.Functionality{Behavior: &pb.Behavior{Maintainer: principal.String(), Name: "echo", Tag: "1"}, Variant: &pb.Variant{Maintainer: principal.String(), Name: "public-echo", Tag: "1"}}
	scoring := &pb.Functionality{Behavior: &pb.Behavior{Maintainer: "demo", Name: "score", Tag: "1"}, Variant: &pb.Variant{Maintainer: "demo", Name: "ingress-time", Tag: "1"}}
	mux := http.NewServeMux()
	path, handler := index.NewHandler(&index.Server{Queries: queries.New(db), Scorers: []index.Scorer{{Functionality: scoring, Score: func(_ *pb.Provider, _ int64) float64 { return 1 }}}})
	mux.Handle(path, handler)
	discovery := index.NewDiscoveryHandler(db)
	mux.Handle("/v1/discovery/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The deployed Envoy authenticates DPoP and supplies this header.
		r.Header.Set("X-User-Id", principal.String())
		discovery.ServeHTTP(w, r)
	}))
	server := httptest.NewServer(mux)
	defer server.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/.well-known/paid-prices.json" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"prices":[{"service":"p:echo","coinType":1,"coinEnvironment":3,"unitPrices":{"METER_TYPE_EGRESS_BYTES":1.5}},{"service":"p:echo","coinType":1,"coinEnvironment":2,"unitPrices":{"METER_TYPE_EGRESS_BYTES":3}}]}`))
	}))
	defer source.Close()
	advertisement, err := protojson.Marshal(&pb.ProviderAdvertisement{Functionality: functionality, Providers: []*pb.Provider{{Origin: "https://provider.example", Principal: principal.String(), CoinType: 1, CoinEnvironment: 3}, {Origin: "https://provider.example", Principal: principal.String(), CoinType: 1, CoinEnvironment: 2}}})
	if err != nil {
		t.Fatal(err)
	}
	raw := func(v any) json.RawMessage {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	cfg := config{Indices: []string{server.URL}, Lifetime: "1h", PriceSources: map[string]string{"https://provider.example": source.URL}, Advertisements: []map[string]json.RawMessage{{"version": raw("paid.provider.discovery.v1"), "publisher_principal": raw(principal.String()), "advertisement": advertisement}}}
	if err := publish(ctx, cfg, server.Client(), signer, func(context.Context, string) (string, error) { return "fixture", nil }); err != nil {
		t.Fatal(err)
	}
	client := indexconnect.NewIndexServiceClient(server.Client(), server.URL)
	request := connect.NewRequest(&pb.SearchProviderRequest{Functionality: functionality, ProviderScorings: []*pb.Functionality{scoring}})
	request.Header().Set("X-User-Id", principal.String())
	request.Header().Set("X-Request-Id", "price-publication")
	response, err := client.SearchProvider(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	ads := response.Msg.GetProviderAdvertisements()
	if len(ads) != 1 || len(ads[0].GetProviders()) != 2 {
		t.Fatalf("unexpected advertisements: %v", ads)
	}
	expected := map[int32]float64{3: 1.5, 2: 3}
	seen := map[int32]bool{}
	for _, provider := range ads[0].GetProviders() {
		environment := int32(provider.GetCoinEnvironment())
		schedules := provider.GetPriceSchedules()
		if seen[environment] || len(schedules) != 1 || schedules[0].GetService() != "p:echo" || schedules[0].GetUnitPrices()["METER_TYPE_EGRESS_BYTES"] != expected[environment] {
			t.Fatalf("unexpected published prices for environment %d: %v", environment, schedules)
		}
		seen[environment] = true
	}
	if !seen[3] || !seen[2] {
		t.Fatalf("missing published environment: %v", seen)
	}
}
