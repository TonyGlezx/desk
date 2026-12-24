import { Hero } from "./hero";
import { Chatbot } from "./chatbot";

const hero = document.getElementById("hero");
if (hero) {
  new Hero(hero).mount();
}

const chat = document.getElementById("chat");
if (chat) {
  new Chatbot(chat).mount();
}
