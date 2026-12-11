package kvstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"time"

	"connectrpc.com/connect"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/certjws"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/middleware"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/kvstore/v1"
	"github.com/ipfs/go-cid"
)

type retentionSigner struct {
	signer  *certjws.Signer
	origins []string
}

func loadRetentionSigner(certFile, keyFile, originsJSON string) (*retentionSigner, error) {
	if certFile == "" && keyFile == "" {
		return nil, nil
	}
	certificate, err := os.ReadFile(certFile)
	if err != nil {
		return nil, fmt.Errorf("load retention certificate chain: %w", err)
	}
	key, err := os.ReadFile(keyFile)
	if err != nil {
		return nil, fmt.Errorf("load retention signing key: %w", err)
	}
	signer, err := certjws.NewSigner(certificate, key)
	if err != nil {
		return nil, fmt.Errorf("configure retention signer: %w", err)
	}
	var origins []string
	if err := json.Unmarshal([]byte(originsJSON), &origins); err != nil || len(origins) == 0 {
		return nil, errors.New("RETENTION_ORIGINS must contain a JSON array of provider origins")
	}
	for _, origin := range origins {
		u, err := url.Parse(origin)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil || u.Path != "" || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
			return nil, fmt.Errorf("invalid retention origin %q", origin)
		}
	}
	return &retentionSigner{signer: signer, origins: origins}, nil
}

type retentionClaim struct {
	Version       string    `json:"version"`
	RootCID       string    `json:"cid"`
	ServingPolicy string    `json:"serving_policy"`
	Origins       []string  `json:"origins"`
	ValidUntil    time.Time `json:"min_valid_until"`
}

func (s *Server) RetainDAG(ctx context.Context, req *connect.Request[pb.RetainDAGRequest]) (*connect.Response[pb.RetainDAGResponse], error) {
	if _, err := middleware.SessionFromContext(ctx); err != nil {
		return nil, connect.NewError(connect.CodeUnauthenticated, err)
	}
	duration := req.Msg.GetMinimumRetention()
	if err := duration.CheckValid(); err != nil || duration.AsDuration() <= 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("a positive minimum retention is required"))
	}
	root, err := cid.Decode(req.Msg.GetRootCid())
	if err != nil || root.Type() != cid.DagProtobuf {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("a DAG-PB root CID is required"))
	}
	if s.s3Store == nil || s.retentionSigner == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("signed blob retention is not configured"))
	}
	deadline, err := s.s3Store.RetainBlobDAG(ctx, root, time.Now().Add(duration.AsDuration()))
	if err != nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, err)
	}
	payload, err := json.Marshal(retentionClaim{
		Version: "paid.kvstore.retention.v1", RootCID: cid.NewCidV1(root.Type(), root.Hash()).String(),
		ServingPolicy: "all_served_and_here", Origins: s.retentionSigner.origins, ValidUntil: deadline.UTC(),
	})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	signed, err := s.retentionSigner.signer.Sign(payload)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&pb.RetainDAGResponse{Receipt: signed}), nil
}
