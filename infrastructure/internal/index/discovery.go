package index

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"buf.build/go/protovalidate"
	indexdb "github.com/atticplaygroup/paid-services/infrastructure/internal/index/db/sqlc"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/certjws"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/connecthttp"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/index/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"github.com/ipfs/go-cid"
	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/lestrrat-go/jwx/v3/jws"
	"google.golang.org/protobuf/encoding/protojson"
)

const (
	MetaAdvertisementPath       = "/v1/discovery/indices"
	CollectionAdvertisementPath = "/v1/discovery/collections"
	ServiceAdvertisementPath    = "/v1/discovery/providers"
)

type discoveryTerms struct {
	CoinType        string    `json:"coin_type"`
	CoinEnvironment string    `json:"coin_environment"`
	Exchanges       []string  `json:"exchange_provider_principals"`
	Origins         []string  `json:"origins"`
	IngressPrice    int64     `json:"ingress_price"`
	DurationPrice   int64     `json:"duration_price"`
	EgressPrice     int64     `json:"egress_price"`
	ReadPrice       int64     `json:"read_price"`
	WritePrice      int64     `json:"write_price"`
	ExpireTime      time.Time `json:"expire_time"`
	VariantKey      string    `json:"variant_key"`
}

type metaAdvertisement struct {
	discoveryTerms
	Version                      string `json:"version"`
	FunctionalityBehaviorID      string `json:"functionality_behavior_id"`
	FunctionalityBehaviorVersion string `json:"functionality_behavior_version"`
	IndexBehaviorID              string `json:"index_behavior_id"`
	IndexBehaviorVersion         string `json:"index_behavior_version"`
	Provider                     string `json:"index_provider_principal"`
}

type collectionAdvertisement struct {
	discoveryTerms
	Version         string    `json:"version"`
	BehaviorID      string    `json:"behavior_id"`
	BehaviorVersion string    `json:"behavior_version"`
	Provider        string    `json:"provider_principal"`
	Receipt         string    `json:"provider_receipt"`
	Proposer        string    `json:"proposer_principal"`
	CID             string    `json:"cid"`
	ServingPolicy   string    `json:"serving_policy"`
	ValidUntil      time.Time `json:"min_valid_until"`
	StoragePrice    int64     `json:"storage_price"`
}

func NewDiscoveryHandler(db *sql.DB) http.Handler {
	mux := http.NewServeMux()
	validator := connecthttp.NewValidator()
	queries := indexdb.New(db)
	mux.HandleFunc("POST "+MetaAdvertisementPath, func(w http.ResponseWriter, r *http.Request) {
		handleDiscoveryWrite(w, r, func(signature string, payload []byte) (string, bool, error) {
			return writeMetaAdvertisement(r.Context(), db, signature, payload)
		})
	})
	mux.HandleFunc("POST "+CollectionAdvertisementPath, func(w http.ResponseWriter, r *http.Request) {
		handleDiscoveryWrite(w, r, func(signature string, payload []byte) (string, bool, error) {
			return writeCollectionAdvertisement(r.Context(), db, signature, payload)
		})
	})
	mux.HandleFunc("POST "+ServiceAdvertisementPath, func(w http.ResponseWriter, r *http.Request) {
		handleDiscoveryWrite(w, r, func(signature string, payload []byte) (string, bool, error) {
			return writeServiceAdvertisement(r.Context(), queries, validator, signature, payload)
		})
	})
	return mux
}

func writeServiceAdvertisement(ctx context.Context, queries *indexdb.Queries, validator protovalidate.Validator, signature string, payload []byte) (string, bool, error) {
	var row struct {
		Version       string          `json:"version"`
		Publisher     string          `json:"publisher_principal"`
		Advertisement json.RawMessage `json:"advertisement"`
	}
	if err := decodeDiscoveryJSON(strings.NewReader(string(payload)), &row); err != nil || row.Version != "paid.provider.discovery.v1" {
		return "", false, fmt.Errorf("invalid provider advertisement")
	}
	if err := verifyProposerSignature(signature, row.Publisher); err != nil {
		return "", false, err
	}
	advertisement := new(pb.ProviderAdvertisement)
	if err := protojson.Unmarshal(row.Advertisement, advertisement); err != nil || advertisement.Signature != "" {
		return "", false, fmt.Errorf("invalid unsigned provider advertisement")
	}
	advertisement.Signature = signature
	if err := validator.Validate(advertisement); err != nil {
		return "", false, err
	}
	now := time.Now().UTC()
	for _, provider := range advertisement.Providers {
		if err := validateProvider(provider, now, 0); err != nil {
			return "", false, err
		}
	}
	body, err := protojson.Marshal(advertisement)
	if err != nil {
		return "", true, err
	}
	functionality := hash(advertisement.Functionality)
	rowHash := sha256.Sum256([]byte(functionality + "\x00" + row.Publisher))
	id := hex.EncodeToString(rowHash[:])
	err = queries.PutAdvertisement(ctx, indexdb.PutAdvertisementParams{
		ID: id, Functionality: functionality, Publisher: row.Publisher, Advertisement: body, IngressTime: now.UnixMilli(),
	})
	return id, true, err
}

func handleDiscoveryWrite(w http.ResponseWriter, r *http.Request, write func(string, []byte) (string, bool, error)) {
	// The gateway authenticates and injects this metering identity. The signed
	// payload independently determines which provider or proposer owns the row.
	if r.Header.Get("X-User-Id") == "" {
		http.Error(w, "missing authenticated paying principal", http.StatusUnauthorized)
		return
	}
	var request struct {
		Signature string `json:"signature"`
	}
	if err := decodeDiscoveryJSON(http.MaxBytesReader(w, r.Body, 1<<20), &request); err != nil {
		http.Error(w, "expected one signed advertisement", http.StatusBadRequest)
		return
	}
	parts := strings.Split(request.Signature, ".")
	if len(parts) != 3 {
		http.Error(w, "expected a compact JWS", http.StatusBadRequest)
		return
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		http.Error(w, "invalid JWS payload", http.StatusBadRequest)
		return
	}
	id, valid, err := write(request.Signature, payload)
	if err != nil {
		if !valid {
			http.Error(w, err.Error(), http.StatusBadRequest)
		} else {
			log.Printf("write discovery advertisement: %v", err)
			http.Error(w, "could not store advertisement", http.StatusInternalServerError)
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"id": id})
}

func decodeDiscoveryJSON(reader io.Reader, destination any) error {
	decoder := json.NewDecoder(reader)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return fmt.Errorf("unexpected data after JSON object")
	}
	return nil
}

func (t discoveryTerms) validate(now time.Time) error {
	if t.CoinType == "" || len(t.CoinType) > 64 || len(t.VariantKey) > 256 || !t.ExpireTime.After(now) {
		return fmt.Errorf("invalid coin type, variant key, or expiry")
	}
	if !slices.Contains([]string{"mainnet", "devnet", "testnet", "localnet"}, t.CoinEnvironment) {
		return fmt.Errorf("invalid coin environment")
	}
	if len(t.Origins) == 0 || len(t.Origins) > 32 || len(t.Exchanges) > 32 {
		return fmt.Errorf("invalid origin or exchange count")
	}
	for _, origin := range t.Origins {
		u, err := url.Parse(origin)
		if err != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.Path != "" || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
			return fmt.Errorf("invalid advertised origin")
		}
	}
	for _, principal := range t.Exchanges {
		if _, err := cid.Decode(principal); err != nil {
			return fmt.Errorf("invalid exchange principal")
		}
	}
	for _, price := range []int64{t.IngressPrice, t.DurationPrice, t.EgressPrice, t.ReadPrice, t.WritePrice} {
		if price < 0 {
			return fmt.Errorf("prices must be nonnegative")
		}
	}
	return nil
}

func discoveryID(fields ...string) string {
	payload, _ := json.Marshal(fields)
	hash := sha256.Sum256(payload)
	return hex.EncodeToString(hash[:])
}

func behaviorIDValid(id string) bool {
	_, err := hex.DecodeString(id)
	return len(id) == 64 && err == nil && id == strings.ToLower(id)
}

func jsonList(list []string) string {
	if list == nil {
		return "[]"
	}
	data, _ := json.Marshal(list)
	return string(data)
}

func writeMetaAdvertisement(ctx context.Context, db *sql.DB, signature string, payload []byte) (string, bool, error) {
	var row metaAdvertisement
	if err := decodeDiscoveryJSON(strings.NewReader(string(payload)), &row); err != nil {
		return "", false, fmt.Errorf("invalid index advertisement: %w", err)
	}
	if row.Version != "paid.index.discovery.v1" || !behaviorIDValid(row.FunctionalityBehaviorID) || !behaviorIDValid(row.IndexBehaviorID) || row.FunctionalityBehaviorVersion == "" || len(row.FunctionalityBehaviorVersion) > 256 || row.IndexBehaviorVersion == "" || len(row.IndexBehaviorVersion) > 256 {
		return "", false, fmt.Errorf("invalid index behavior or version")
	}
	if _, err := certjws.Verify(signature, row.Provider); err != nil {
		return "", false, err
	}
	now := time.Now().UTC()
	if err := row.validate(now); err != nil {
		return "", false, err
	}
	id := discoveryID(row.Provider, row.FunctionalityBehaviorID, row.IndexBehaviorID, row.VariantKey)
	_, err := db.ExecContext(ctx, `INSERT INTO index_advertisements
		(id, functionality_behavior_id, functionality_behavior_version, index_behavior_id, index_behavior_version,
		 coin_type, coin_environment, index_provider_principal, exchange_provider_principals, origins, ingress_price,
		 duration_price, egress_price, read_price, write_price, update_time, expire_time, score)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
		ON DUPLICATE KEY UPDATE functionality_behavior_version=incoming.functionality_behavior_version,
		index_behavior_version=incoming.index_behavior_version, coin_type=incoming.coin_type,
		coin_environment=incoming.coin_environment, exchange_provider_principals=incoming.exchange_provider_principals,
		origins=incoming.origins, ingress_price=incoming.ingress_price, duration_price=incoming.duration_price,
		egress_price=incoming.egress_price, read_price=incoming.read_price, write_price=incoming.write_price,
		update_time=incoming.update_time, expire_time=incoming.expire_time, score=incoming.score`,
		id, row.FunctionalityBehaviorID, row.FunctionalityBehaviorVersion, row.IndexBehaviorID, row.IndexBehaviorVersion,
		row.CoinType, row.CoinEnvironment, row.Provider, jsonList(row.Exchanges), jsonList(row.Origins), row.IngressPrice,
		row.DurationPrice, row.EgressPrice, row.ReadPrice, row.WritePrice, now, row.ExpireTime.UTC(), now.UnixMilli())
	return id, true, err
}

func writeCollectionAdvertisement(ctx context.Context, db *sql.DB, signature string, payload []byte) (string, bool, error) {
	var row collectionAdvertisement
	if err := decodeDiscoveryJSON(strings.NewReader(string(payload)), &row); err != nil {
		return "", false, fmt.Errorf("invalid collection advertisement: %w", err)
	}
	if row.Version != "paid.kvstore.discovery.v1" || !behaviorIDValid(row.BehaviorID) || row.BehaviorVersion == "" || len(row.BehaviorVersion) > 256 || row.StoragePrice < 0 {
		return "", false, fmt.Errorf("invalid collection behavior, version, or price")
	}
	if err := verifyProposerSignature(signature, row.Proposer); err != nil {
		return "", false, err
	}
	now := time.Now().UTC()
	if err := row.validate(now); err != nil {
		return "", false, err
	}
	if err := verifyCollectionReceipt(row, now); err != nil {
		return "", false, err
	}
	id := discoveryID(row.Proposer, row.Provider, row.BehaviorID, row.CID, row.VariantKey)
	_, err := db.ExecContext(ctx, `INSERT INTO kvstore_advertisements
		(id, behavior_id, behavior_version, coin_type, coin_environment, provider_principal, provider_receipts,
		 proposer_principal, proposer_signature, exchange_provider_principals, origins, cid, serving_policy,
		 min_valid_until, ingress_price, duration_price, egress_price, read_price, write_price, storage_price,
		 update_time, expire_time, score)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
		ON DUPLICATE KEY UPDATE behavior_version=incoming.behavior_version, coin_type=incoming.coin_type,
		coin_environment=incoming.coin_environment, provider_receipts=incoming.provider_receipts,
		proposer_signature=incoming.proposer_signature, exchange_provider_principals=incoming.exchange_provider_principals,
		origins=incoming.origins, serving_policy=incoming.serving_policy, min_valid_until=incoming.min_valid_until,
		ingress_price=incoming.ingress_price, duration_price=incoming.duration_price, egress_price=incoming.egress_price,
		read_price=incoming.read_price, write_price=incoming.write_price, storage_price=incoming.storage_price,
		update_time=incoming.update_time, expire_time=incoming.expire_time, score=incoming.score`,
		id, row.BehaviorID, row.BehaviorVersion, row.CoinType, row.CoinEnvironment, row.Provider, row.Receipt,
		row.Proposer, signature, jsonList(row.Exchanges), jsonList(row.Origins), row.CID, row.ServingPolicy,
		row.ValidUntil.UTC(), row.IngressPrice, row.DurationPrice, row.EgressPrice, row.ReadPrice, row.WritePrice,
		row.StoragePrice, now, row.ExpireTime.UTC(), now.UnixMilli())
	return id, true, err
}

func verifyProposerSignature(signature, principal string) error {
	message, err := jws.Parse([]byte(signature))
	if err != nil || len(message.Signatures()) != 1 {
		return fmt.Errorf("invalid proposer signature")
	}
	headers := message.Signatures()[0].ProtectedHeaders()
	if chain, ok := headers.X509CertChain(); ok && chain != nil {
		_, err := certjws.Verify(signature, principal)
		return err
	}
	key, ok := headers.JWK()
	if !ok || key == nil || key.Has("d") {
		return fmt.Errorf("public proposer signing JWK required")
	}
	var public ecdsa.PublicKey
	if err := jwk.Export(key, &public); err != nil || public.Curve != elliptic.P256() {
		return fmt.Errorf("ES256 proposer key required")
	}
	signer, err := utils.FormatPrincipal(&public)
	if err != nil || signer.String() != principal {
		return fmt.Errorf("signature does not match proposer principal")
	}
	_, err = jws.Verify([]byte(signature), jws.WithKey(jwa.ES256(), &public))
	return err
}

func verifyCollectionReceipt(row collectionAdvertisement, now time.Time) error {
	root, err := cid.Decode(row.CID)
	if err != nil || root.Type() != cid.DagProtobuf || root.Version() != 1 {
		return fmt.Errorf("collection root must be a DAG-PB CIDv1")
	}
	payload, err := certjws.Verify(row.Receipt, row.Provider)
	if err != nil {
		return fmt.Errorf("verify provider receipt: %w", err)
	}
	var claim struct {
		Version       string    `json:"version"`
		CID           string    `json:"cid"`
		ServingPolicy string    `json:"serving_policy"`
		Origins       []string  `json:"origins"`
		ValidUntil    time.Time `json:"min_valid_until"`
	}
	if err := json.Unmarshal(payload, &claim); err != nil {
		return fmt.Errorf("decode provider receipt: %w", err)
	}
	if claim.Version != "paid.kvstore.retention.v1" || claim.CID != row.CID || claim.ServingPolicy != row.ServingPolicy || !row.ValidUntil.After(now) || claim.ValidUntil.Before(row.ValidUntil) {
		return fmt.Errorf("provider receipt does not cover the advertised collection")
	}
	for _, origin := range row.Origins {
		if !slices.Contains(claim.Origins, origin) {
			return fmt.Errorf("provider receipt does not cover the advertised origin")
		}
	}
	return nil
}
