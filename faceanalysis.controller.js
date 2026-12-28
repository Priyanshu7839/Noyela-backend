// controllers/facialAnalysisController.js

import "dotenv/config";
import OpenAI from "openai";
import { MasterPrompt } from "./masterPrompt.js";

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});


export const analyzeFace = async (req, res) => {
  try {
    // 1. Validate uploaded images
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Please upload the required front-facing facial image.",
      });
    }

    if (req.files.length !== 1) {
      return res.status(400).json({
        success: false,
        message: "Exactly one front-facing facial image is required.",
        received: req.files.length,
      });
    }

    // 2. Prepare the single front-facing image for OpenAI
    const file = req.files[0];
    if (!file.mimetype.startsWith("image/")) {
      throw new Error("The uploaded front-facing file is not a valid image.");
    }
    const base64Image = file.buffer.toString("base64");

    // 3. Combine the master prompt and all images
    const content = [
      {
        type: "input_text",
        text: MasterPrompt,
      },
      { type: "input_text", text: "Image 1: Front-facing view" },
      {
        type: "input_image",
        image_url: `data:${file.mimetype};base64,${base64Image}`,
        detail: "high",
      },
    ];

    // 4. Send the single front-facing image to OpenAI
    const response = await openai.responses.create({
      model: "gpt-5.6",
      input: [
        {
          role: "user",
          content,
        },
      ],
    });

    // 5. Parse the model's JSON response
    const output = response.output_text;

    if (!output) {
      throw new Error("OpenAI returned an empty response.");
    }

    let analysis;

    try {
      analysis = JSON.parse(output);
    } catch {
      console.error("Invalid JSON from OpenAI:", output);
      throw new Error("OpenAI returned an invalid JSON response.");
    }

    // 6. Return the analysis
    if (analysis.status === "error") {
      return res.status(422).json({
        success: false,
        data: analysis,
      });
    }

    return res.status(200).json({
      success: true,
      data: analysis,
    });

  } catch (error) {
    console.error("Facial analysis error:", error);

    return res.status(500).json({
      success: false,
      message: "Facial analysis failed.",
      error: error.message,
    });
  }
};

