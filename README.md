# 声研究 Studio (Koe Studio)

Gemini TTS モデルを呼び出し、声のパラメータや演出指示を直感的に編集しながら、ボイスプリセットを作成・保存・聴き比べできるローカルWebクライアントです。

## 主な機能

- **全5種類のGemini TTSモデルに対応**: `gemini-3.8-flash-tts` / `gemini-3.8-flash-lite-tts` / `gemini-3.1-flash-tts-preview` / `gemini-2.5-flash-preview-tts` / `gemini-2.5-pro-preview-tts`（起動時にAPIから利用可能モデルを自動取得）
- **30種類のプリビルドボイス検索＆ワンクリック試聴**: カテゴリ別フィルタ・検索・日本語特徴ラベル付きで全30声から選択可能
- **直感的な声チューニング**:
  - 5軸スライダー（話すテンポ / 声のトーン・明るさ / 声の張り・エネルギー / 抑揚 / マイク距離感）
  - 感情・ムードチップ、話し方の役割（ロール）、アクセント・自由ディレクション
  - Temperature スライダー（送信ON/OFF切替対応）
  - 自動生成された演出プロンプト＆API送信ペイロードの確認・手動上書き
- **1話者 & 2話者対談モード**: 3.8系の `speechMetadata.speaker` と 2.5系のディレクターズ・ノート形式を自動切替
- **ボーカルタグ挿入**: `<short pause>`, `<breath>`, `<sigh>`, `<gasp>`, `<laugh>` などをカーソル位置へワンクリック挿入
- **波形スタジオプレイヤー＆履歴聴き比べ**: Web Audio波形表示、クリックシーク、ループ、再生速度切替（0.75x〜1.5x）、WAVダウンロード、生成テイクの聴き比べ
- **音声モデル学習用データセット出力（1話者プリセット）**:
  - ITAコーパス（EMOTION 100文 + RECITATION 324文 = 424文、パブリックドメイン）や独自台本（`.txt` 読込・追加併用可）を一括合成
  - 後処理（前後無音トリム・`-1 dBFS` ピーク正規化）と品質チェック（長さ・無音・音割れ検知＋自動リトライ）
  - マスター24kHz WAVをローカル（`data/datasets/`）に保持し、ダウンロード時に選択ツール別形式へ変換して ZIP 出力：
    - **Style-Bert-VITS2** (`esd.list`, 24kHz / 44.1kHz)
    - **GPT-SoVITS** (`train.list` + `rewrite_paths.py`, 24kHz)
    - **Piper / LJSpeech** (`metadata.csv` 2列 & 3列, 22050Hz)
    - **MYCOEIROINK / COEIROINK** (`transcripts_utf8.txt`, 44100Hz)
    - **RVC** (個別クリップ + 0.3秒無音挟みの結合長尺WAV, 24k / 40k / 48kHz)
  - RPM 制限時の自動バックオフ、RPD（日次上限）枯渇時の自動一時停止、サーバー再起動後の未完了分スキップ再開、失敗分・警告分の再生成に対応
  - ※ 22050Hz / 40kHz / 44.1kHz / 48kHz へのリサンプリングには `ffmpeg` を使用します。
  - ※ **利用規約上の注意**: Gemini API 追加利用規約では「Gemini API / Google AI Studio と競合するモデルの開発」への利用が制限されています。用途が規約に適合するかの最終判断は利用者ご自身で行ってください。
- **ローカル永続化 & JSON入出力**: プリセットは `data/presets.json`、生成音声は `data/audio/` に保存され、JSONエクスポート／インポートにも対応

## セットアップ & 起動

1. `.env` に `GEMINI_API_KEY` を設定します（`.env.example` 参照）。
2. 依存パッケージをインストールします:
   ```bash
   npm install
   ```
3. 開発モードで起動します（APIサーバー `http://127.0.0.1:3456` + フロントエンド `http://localhost:5173`）:
   ```bash
   npm run dev
   ```
4. 本番ビルド＆単一サーバー起動（`http://127.0.0.1:3456`）:
   ```bash
   npm run build
   npm start
   ```

## テスト

```bash
npm test
```
