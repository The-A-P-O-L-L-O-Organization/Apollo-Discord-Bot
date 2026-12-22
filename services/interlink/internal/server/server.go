package server

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"connectrpc.com/connect"
	goredis "github.com/redis/go-redis/v9"
	"github.com/rs/zerolog/log"
	"google.golang.org/protobuf/encoding/protojson"

	interlinkv1 "github.com/the-a-p-o-l-l-o-organization/apollo-discord-bot/services/interlink/gen/go/interlink"
	"github.com/the-a-p-o-l-l-o-organization/apollo-discord-bot/services/interlink/gen/go/interlink/interlinkv1connect"
	"github.com/the-a-p-o-l-l-o-organization/apollo-discord-bot/services/interlink/internal/auth"
	"github.com/the-a-p-o-l-l-o-organization/apollo-discord-bot/services/interlink/internal/ratelimit"
	"github.com/the-a-p-o-l-l-o-organization/apollo-discord-bot/services/interlink/internal/registry"
)

const streamBufferSize = 100
const deliveryChannel = "interlink:deliver"

type relayMessage struct {
	Target   string `json:"target"`
	Envelope string `json:"envelope"`
}

type Server struct {
	interlinkv1connect.UnimplementedInterlinkServiceHandler

	registry *registry.Registry
	verifier *auth.Verifier
	limiter  *ratelimit.Limiter
	redis    *goredis.Client

	mu      sync.RWMutex
	streams map[string]chan *interlinkv1.Envelope
}

func NewServer(reg *registry.Registry, verifier *auth.Verifier, limiter *ratelimit.Limiter) *Server {
	return &Server{
		registry: reg,
		verifier: verifier,
		limiter:  limiter,
		redis:    reg.Client(),
		streams:  make(map[string]chan *interlinkv1.Envelope),
	}
}

func (s *Server) Send(ctx context.Context, req *connect.Request[interlinkv1.Envelope]) (*connect.Response[interlinkv1.SendResponse], error) {
	env := req.Msg
	s.handleIncoming(ctx, env)
	return connect.NewResponse(&interlinkv1.SendResponse{
		Accepted:  true,
		MessageId: env.GetId(),
	}), nil
}

func (s *Server) Subscribe(ctx context.Context, req *connect.Request[interlinkv1.SubscribeRequest], stream *connect.ServerStream[interlinkv1.Envelope]) error {
	bodyHash, err := auth.BodyHash(req.Msg)
	if err != nil {
		return connect.NewError(connect.CodeInvalidArgument, err)
	}
	if err := s.verifier.VerifyHandshake(stream.Conn().RequestHeader(), interlinkv1connect.InterlinkServiceSubscribeProcedure, bodyHash); err != nil {
		return connect.NewError(connect.CodeUnauthenticated, err)
	}
	if err := s.verifier.CheckNonce(ctx, req.Header().Get(auth.NonceHeader)); err != nil {
		return connect.NewError(connect.CodeUnauthenticated, err)
	}

	botID := req.Msg.GetBotId()
	if botID == "" {
		return connect.NewError(connect.CodeUnauthenticated, auth.ErrUnknownBot)
	}

	msgCh := s.attachStream(botID)
	defer s.detachStream(botID, msgCh)

	filter := make(map[string]struct{}, len(req.Msg.GetMessageTypes()))
	for _, t := range req.Msg.GetMessageTypes() {
		filter[t] = struct{}{}
	}

	for {
		select {
		case <-ctx.Done():
			return nil
		case env, ok := <-msgCh:
			if !ok {
				return nil
			}
			if len(filter) > 0 {
				if _, ok := filter[env.GetType()]; !ok {
					continue
				}
			}
			if err := stream.Send(env); err != nil {
				return err
			}
		}
	}
}

func (s *Server) Connect(ctx context.Context, stream *connect.BidiStream[interlinkv1.Envelope, interlinkv1.Envelope]) error {
	if err := s.verifier.VerifyHandshake(stream.RequestHeader(), interlinkv1connect.InterlinkServiceConnectProcedure, auth.EmptyBodyHash()); err != nil {
		return connect.NewError(connect.CodeUnauthenticated, err)
	}
	handshakeTS, err := headerTimestamp(stream.RequestHeader().Get(auth.TimestampHeader))
	if err != nil {
		return connect.NewError(connect.CodeUnauthenticated, err)
	}
	if err := s.verifier.VerifyMessage(ctx, stream.RequestHeader().Get(auth.NonceHeader), handshakeTS); err != nil {
		return connect.NewError(connect.CodeUnauthenticated, err)
	}

	var botID string
	var msgCh chan *interlinkv1.Envelope
	var senderDone <-chan error

	startSender := func() {
		ch := make(chan error, 1)
		senderDone = ch
		go s.pumpStream(ctx, stream, msgCh, ch)
	}

	shutdown := func() error {
		if msgCh == nil {
			return nil
		}
		s.detachAndClose(botID, msgCh)
		select {
		case err := <-senderDone:
			return err
		case <-ctx.Done():
			return nil
		}
	}

	for {
		env, err := stream.Receive()
		if err != nil {
			if serr := shutdown(); serr != nil {
				return serr
			}
			return nil
		}

		if err := s.verifier.VerifyMessage(ctx, env.GetNonce(), env.GetTimestamp()); err != nil {
			log.Warn().Err(err).Str("bot", env.GetSource()).Msg("Stream message rejected")
			continue
		}
		if !s.limiter.Allow(env.GetSource()) {
			log.Warn().Str("bot", env.GetSource()).Msg("Stream message rate limited")
			continue
		}

		if msgCh == nil {
			botID = env.GetSource()
			if botID == "" {
				return connect.NewError(connect.CodeUnauthenticated, auth.ErrUnknownBot)
			}
			msgCh = s.attachStream(botID)
			startSender()
		} else if env.GetSource() != botID {
			if serr := shutdown(); serr != nil {
				return serr
			}
			return connect.NewError(connect.CodeUnauthenticated, auth.ErrInvalidAuth)
		}

		s.handleIncoming(ctx, env)
	}
}

func (s *Server) RegisterBot(ctx context.Context, req *connect.Request[interlinkv1.RegisterBotRequest]) (*connect.Response[interlinkv1.RegisterBotResponse], error) {
	info, err := s.registry.Register(ctx, req.Msg)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&interlinkv1.RegisterBotResponse{
		Success: true,
		BotId:   info.GetBotId(),
	}), nil
}

func (s *Server) Heartbeat(ctx context.Context, req *connect.Request[interlinkv1.HeartbeatRequest]) (*connect.Response[interlinkv1.HeartbeatResponse], error) {
	if err := s.registry.Heartbeat(ctx, req.Msg.GetBotId()); err != nil {
		return nil, connect.NewError(connect.CodeNotFound, err)
	}
	return connect.NewResponse(&interlinkv1.HeartbeatResponse{
		Alive:      true,
		ServerTime: time.Now().UnixMilli(),
	}), nil
}

func (s *Server) UnregisterBot(ctx context.Context, req *connect.Request[interlinkv1.UnregisterBotRequest]) (*connect.Response[interlinkv1.UnregisterBotResponse], error) {
	if err := s.registry.Unregister(ctx, req.Msg.GetBotId()); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&interlinkv1.UnregisterBotResponse{
		Success: true,
	}), nil
}

func (s *Server) ListBots(ctx context.Context, req *connect.Request[interlinkv1.ListBotsRequest]) (*connect.Response[interlinkv1.ListBotsResponse], error) {
	bots, err := s.registry.List(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&interlinkv1.ListBotsResponse{
		Bots: bots,
	}), nil
}

func (s *Server) GetBotInfo(ctx context.Context, req *connect.Request[interlinkv1.GetBotInfoRequest]) (*connect.Response[interlinkv1.BotInfo], error) {
	info, err := s.registry.Get(ctx, req.Msg.GetBotId())
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, err)
	}
	return connect.NewResponse(info), nil
}

func (s *Server) attachStream(botID string) chan *interlinkv1.Envelope {
	ch := make(chan *interlinkv1.Envelope, streamBufferSize)
	s.mu.Lock()
	if old, ok := s.streams[botID]; ok {
		close(old)
	}
	s.streams[botID] = ch
	s.mu.Unlock()
	return ch
}

func (s *Server) detachStream(botID string, ch chan *interlinkv1.Envelope) {
	s.mu.Lock()
	if cur, ok := s.streams[botID]; ok && cur == ch {
		delete(s.streams, botID)
	}
	s.mu.Unlock()
}

func (s *Server) detachAndClose(botID string, ch chan *interlinkv1.Envelope) {
	s.mu.Lock()
	if cur, ok := s.streams[botID]; ok && cur == ch {
		delete(s.streams, botID)
		close(ch)
	}
	s.mu.Unlock()
}

func (s *Server) pumpStream(ctx context.Context, stream *connect.BidiStream[interlinkv1.Envelope, interlinkv1.Envelope], msgCh <-chan *interlinkv1.Envelope, sendErr chan<- error) {
	for {
		select {
		case <-ctx.Done():
			return
		case env, ok := <-msgCh:
			if !ok {
				select {
				case sendErr <- nil:
				default:
				}
				return
			}
			if err := stream.Send(env); err != nil {
				select {
				case sendErr <- err:
				default:
				}
				return
			}
		}
	}
}

func (s *Server) handleIncoming(ctx context.Context, env *interlinkv1.Envelope) {
	if env.GetTarget() == "" || env.GetTarget() == "*" {
		s.broadcast(env)
		s.publishRelay(ctx, "", env)
		return
	}
	if !s.sendToBot(env.GetTarget(), env) {
		s.publishRelay(ctx, env.GetTarget(), env)
	}
}

func (s *Server) sendToBot(targetBotID string, env *interlinkv1.Envelope) bool {
	s.mu.RLock()
	ch, ok := s.streams[targetBotID]
	if !ok {
		s.mu.RUnlock()
		return false
	}
	select {
	case ch <- env:
		s.mu.RUnlock()
		return true
	default:
		s.mu.RUnlock()
		log.Warn().Str("target", targetBotID).Msg("Stream buffer full, dropping message")
		return true
	}
}

func (s *Server) broadcast(env *interlinkv1.Envelope) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for botID, ch := range s.streams {
		if botID == env.GetSource() {
			continue
		}
		select {
		case ch <- env:
		default:
		}
	}
}

func (s *Server) publishRelay(ctx context.Context, target string, env *interlinkv1.Envelope) {
	if s.redis == nil {
		return
	}
	payload, err := protojson.Marshal(env)
	if err != nil {
		log.Warn().Err(err).Msg("Failed to marshal interlink relay envelope")
		return
	}
	msg, err := json.Marshal(relayMessage{Target: target, Envelope: string(payload)})
	if err != nil {
		log.Warn().Err(err).Msg("Failed to marshal interlink relay message")
		return
	}
	if err := s.redis.Publish(ctx, deliveryChannel, msg).Err(); err != nil {
		log.Warn().Err(err).Msg("Failed to publish interlink relay message")
	}
}

func (s *Server) StartDeliveryRelay(ctx context.Context) {
	if s.redis == nil {
		return
	}
	sub := s.redis.Subscribe(ctx, deliveryChannel)
	go func() {
		defer func() { _ = sub.Close() }()
		ch := sub.Channel()
		for {
			select {
			case <-ctx.Done():
				return
			case msg, ok := <-ch:
				if !ok {
					return
				}
				var relay relayMessage
				if err := json.Unmarshal([]byte(msg.Payload), &relay); err != nil {
					log.Warn().Err(err).Msg("Failed to decode interlink relay message")
					continue
				}
				var env interlinkv1.Envelope
				if err := protojson.Unmarshal([]byte(relay.Envelope), &env); err != nil {
					log.Warn().Err(err).Msg("Failed to decode interlink relay envelope")
					continue
				}
				if relay.Target == "" || relay.Target == "*" {
					s.broadcast(&env)
					continue
				}
				s.sendToBot(relay.Target, &env)
			}
		}
	}()
}
