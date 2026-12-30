# MasterG 🧑‍🏫
Welcome to **MasterG** 📚

## Project Overview  
**MasterG** is a lightweight, multilingual AI-powered educational platform that writes lessons and translates them into 20 Indian languages. It runs **100% offline** on low-resource devices (4-8GB RAM), and an optional cloud mode writes lessons in seconds.

**Live demo on AWS:** [masterg.thatayush.com](https://masterg.thatayush.com). The demo uses Groq to write; translation and document search run on the server.

## Tech Stack  

### **Frontend**  
- **React 19** with TypeScript  
- **Vite**  
- **Tailwind CSS**  
- **React Router DOM**  
- **KaTeX** (Math Rendering)  
- **HTML5 Canvas API**  

### **Backend**  
- **Bun 1.5** with TypeScript (HTTP server, tests, package manager)  
- **SQLite** (`bun:sqlite`: chats, documents and search vectors in one file)  
- **Tesseract.js** (OCR)  
- **Ollama** (Local AI inference)  

### **Mobile**  
- **Expo + React Native**  
- **Expo Router**  
- **Expo Camera**  
- **Expo SQLite** (Local storage)  
- **llama.rn** (On-device AI processing)  

### **AI & Machine Learning**  
- **DeepSeek-R1 1.5B** (Local reasoning model)  
- **EmbeddingGemma** (Local embeddings for document search)  
- **NLLB-200 600M** (Local multilingual translation, int8 on CTranslate2)  
- **Groq** (Optional: large, very fast cloud models for Stitch)  
- **Modal** (Optional: the same models on a cloud GPU that starts on demand)  
- **Tesseract.js** (Local OCR)  

## Features  
- **AI Whiteboard** 📝 - Generates topic cards, then summarises them, makes flashcards or a mind map, and translates notes
- **AI Chat Interface** 💬 - Document upload with RAG-powered multilingual chat  
- **Last Minute Revision (LMR)** 📚 - Turns a document into a summary, questions, a quiz and recall notes, in your language
- **Educational Poster Generation** 🖼️ - Culturally relevant educational posters  
- **Stitch** 🌎 - Writes a lesson, translates it as you watch, and redoes only the sentences you change. Runs offline or in the cloud
- **Mobile Application** 📱 - Cross-platform offline-capable mobile app  

## Setup and Installation  
1. **Clone this repository:**  
   ```bash
   git clone https://github.com/ayuxy027/MasterG.git
   ```
2. **Install [Bun](https://bun.sh) 1.5 or later, then the dependencies:**  
   ```bash
   cd MasterG/backend && bun install
   cd ../frontend && bun install
   ```
3. **Install [Ollama](https://ollama.com) and pull the models:**  
   ```bash
   ollama pull deepseek-r1:1.5b
   ollama pull embeddinggemma
   ```
4. **Set up translation (Python 3.9 or later, 0.6 GB download):**  
   ```bash
   cd backend/proxy
   python3 -m venv venv
   venv/bin/pip install -r requirements.txt
   venv/bin/python setup_models.py
   ```
5. **Get the language data for reading images, so that works offline too (about 3 MB):**  
   ```bash
   cd backend && bun run setup:ocr
   ```
6. **Start the backend and the frontend, each in its own terminal:**  
   ```bash
   cd backend && bun run dev
   cd frontend && bun run dev
   ```

There is no database to install: the backend creates `backend/data/masterg.db`.

**Note:** MasterG works **100% offline** and needs **no API keys**. All AI runs locally unless you choose Cloud in Stitch.

### Optional: fast cloud models for Stitch
With internet, Stitch can use large models on [Groq](https://console.groq.com/keys). Put a key in `backend/.env`, restart the backend and choose **Cloud** in Stitch:
```bash
GROQ_API_KEY=your-key
```
Lessons written in Cloud mode are sent to Groq. Translation is always Meta's NLLB-200, on your computer, in both modes. **This computer** stays the default and never uses the internet.

### Optional: cloud GPU for Stitch
Used for Cloud when there is no Groq key.
On a slow computer, Stitch can run the same models on a [Modal](https://modal.com) GPU. It starts when a lesson needs it and stops 2 minutes after the last request.
```bash
pip install modal && modal setup
modal deploy gpu/modal_app.py
modal workspace proxy-tokens create --name masterg
```
Put the URL and the token in `backend/.env` as shown in `backend/.env.example`.

How it all fits together: [frontend/ARCHITECTURE.md](frontend/ARCHITECTURE.md).

## Contributing  
**Contributions are welcomed!** 😁  
Let's keep the spirit of open source alive!  

### **Important**  
- Please follow the project's **license terms** before redistributing or modifying.  
- Creating something from scratch takes a lot of hard work, and I hope you respect that. 😄  
- If you have any questions or need permission for something specific, feel free to reach out.  

## Contact  
If you have any inquiries or suggestions, please reach out:  
- **Email:** [ayush421301@gmail.com](mailto:ayush421301@gmail.com)  
- **X (Twitter):** [ayuxy027](https://x.com/ayuxy027)  
- **GitHub:** [ayuxy027](https://github.com/ayuxy027)  

---
