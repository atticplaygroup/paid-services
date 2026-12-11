package server

import (
	"context"
	"time"

	"connectrpc.com/connect"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/exchange/store"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/middleware"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

type Token struct {
	*jwt.RegisteredClaims
	Quantity        int64              `json:"quantity"`
	CoinType        pb.CoinType        `json:"coin"`
	CoinEnvironment pb.CoinEnvironment `json:"env"`
}

func (s *Server) generateJwt(audience string, quantity int64, coin pb.CoinType, environment pb.CoinEnvironment) (string, error) {
	claims := &Token{
		RegisteredClaims: &jwt.RegisteredClaims{
			Issuer:    s.config.TokenIssuer,
			IssuedAt:  jwt.NewNumericDate(time.Now()),
			NotBefore: jwt.NewNumericDate(time.Now()),
			Audience:  jwt.ClaimStrings{audience},
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(s.config.TokenTtl)),
			ID:        uuid.NewString(),
		},
		Quantity:        quantity,
		CoinType:        coin,
		CoinEnvironment: environment,
	}

	compact, err := s.signToken(claims)
	if err != nil {
		return "", status.Errorf(
			codes.InvalidArgument,
			"failed to sign jwt: %v",
			err,
		)
	}
	return compact, err
}

func (s *Server) signToken(claims *Token) (string, error) {
	token := jwt.NewWithClaims(&jwt.SigningMethodEd25519{}, claims)
	token.Header["kid"] = s.config.TokenSigningKeyId
	return token.SignedString(s.config.TokenSigningPrivateKey)
}

func (s *Server) BuyPoints(
	ctx context.Context,
	connectReq *connect.Request[pb.BuyPointsRequest],
) (*connect.Response[pb.BuyPointsResponse], error) {
	session, err := middleware.SessionFromContext(ctx)
	if err != nil {
		return nil, status.Errorf(
			codes.Unauthenticated,
			"session",
		)
	}
	req := connectReq.Msg
	coin := req.GetCoinType()
	if coin == pb.CoinType_COIN_TYPE_UNSPECIFIED {
		coin = pb.CoinType_COIN_TYPE_SUI
	}
	if coin != pb.CoinType_COIN_TYPE_SUI {
		return nil, status.Error(codes.InvalidArgument, "unsupported coin type")
	}
	environment := s.resolveEnvironment(req.GetCoinEnvironment())
	if _, err := s.clientForEnvironment(environment); err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "%v", err)
	}
	// Pass the resolved values through the transaction and the signed receipt.
	resolved := proto.Clone(req).(*pb.BuyPointsRequest)
	resolved.CoinType, resolved.CoinEnvironment = coin, environment
	tx, err := s.store.GetConn().Begin(context.Background())
	if err != nil {
		return nil, status.Errorf(
			codes.Internal,
			"failed to begin transaction: %v",
			err,
		)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	qtx := s.store.WithTx(tx)
	err = s.store.BuyPointsTx(ctx, qtx, &store.BuyPointsTxParams{
		Req:            resolved,
		BuyerPrincipal: session.UserId,
	})
	if err != nil {
		return nil, status.Errorf(
			codes.Internal,
			"failed to execute transaction: %v",
			err,
		)
	}
	jwt, err := s.generateJwt(req.GetAudience(), req.GetAmount(), coin, environment)
	if err != nil {
		return nil, status.Errorf(
			codes.Internal,
			"failed to generate jwt: %v",
			err,
		)
	}
	if err = tx.Commit(context.Background()); err != nil {
		return nil, status.Errorf(
			codes.Internal,
			"failed to commit transaction: %v",
			err,
		)
	}
	return connect.NewResponse(&pb.BuyPointsResponse{
		Token: jwt,
	}), nil
}
