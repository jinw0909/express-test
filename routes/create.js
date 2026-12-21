var express = require('express');
var router = express.Router();

const axios = require('axios');

const OpenAi = require('openai');
const openai = new OpenAi({
    apiKey : process.env.API_KEY
});

const { Sequelize } = require("sequelize");
const { Op } = require('sequelize');
const AWS = require("aws-sdk");
const { Blockmedia, Viewpoint, Analysis, Candidate, Translation } = require('../models');
const {withOpenAIRetry} = require("../services/openaiRetry");
const { responseText, responseJson, idListTool, noArgsTool,
    candidateSchema, finalSchema, analysisSchema, viewpointSchema
} = require('../services/openaiResponses');


AWS.config.update({
    region: process.env.S3_REGION,
    accessKeyId: process.env.S3_KEY,
    secretAccessKey: process.env.S3_PASSWORD
})
const s3 = new AWS.S3();

const Polly = new AWS.Polly({
    signatureVersion: '',
    region: 'us-east-1'
});

const GPT_MODEL = 'gpt-6.1-sol'

async function getCoinPriceWeek() {
    try {
        const response = await fetch('https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=7');
        const data = await response.json();
        return JSON.stringify(data, null, 2);
    } catch(err) {
        console.error("Error: ", err);
        throw err;
    }
}
async function getCoinPriceDay() {
    try {
        const response = await fetch('https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=24')
        const data = await response.json();
        return JSON.stringify(data, null, 2);
    } catch (err) {
        console.error("Failed to fetch Bitcoin prices (24hr) : ", err);
        return { error: err.message }
    }
}

async function getArticlesDay(referenceTime = new Date()) {
    try {
        const endTime = new Date(referenceTime);
        const startTime = new Date(
            endTime.getTime() - 12 * 60 * 60 * 1000
        );

        console.log('[DEBUG] referenceTime:', referenceTime);
        console.log('[DEBUG] startTime UTC:', startTime.toISOString());
        console.log('[DEBUG] endTime UTC:', endTime.toISOString());

        const articleIds = await Blockmedia.findAll({
            where: {
                date: {
                    [Op.gte]: startTime,
                    [Op.lt]: endTime
                }
            },
            attributes: ['id'],
            order: [['id', 'DESC']],
            raw: true
        });

        // 기존 기사 수가 충분하면 기존 방식 유지
        if (articleIds.length >= 4) {
            return articleIds;
        }

        const selectedIds = new Set(
            articleIds.map(article => Number(article.id))
        );

        const pageSize = 50;
        let offset = 0;

        // 기존 Analysis가 생성된 기사로 부족한 개수 보충
        while (articleIds.length < 4) {
            const previousAnalyses = await Analysis.findAll({
                where: {
                    createdAt: {
                        [Op.lt]: endTime
                    }
                },
                attributes: ['id'],
                order: [
                    ['createdAt', 'DESC'],
                    ['id', 'DESC']
                ],
                limit: pageSize,
                offset,
                raw: true
            });

            if (!previousAnalyses.length) {
                break;
            }

            const previousArticles = await Blockmedia.findAll({
                where: {
                    id: {
                        [Op.in]: previousAnalyses.map(a => a.id)
                    },
                    date: {
                        [Op.lt]: startTime
                    }
                },
                attributes: ['id'],
                raw: true
            });

            const validIds = new Set(
                previousArticles.map(a => Number(a.id))
            );

            for (const analysis of previousAnalyses) {
                const id = Number(analysis.id);

                if (!validIds.has(id) || selectedIds.has(id)) {
                    continue;
                }

                articleIds.push({ id });
                selectedIds.add(id);

                console.log('[Fallback] Added article:', id);

                if (articleIds.length >= 4) {
                    break;
                }
            }

            offset += pageSize;
        }

        console.log('Total available articles:', articleIds.length);

        return articleIds;

    } catch (error) {
        console.error('Error in getArticlesDay:', error);
        throw error;
    }
}

async function checkDatabaseTimezone() {
    try {
        const result = await Blockmedia.findOne({
            attributes: ['date'],
            order: [['id', 'DESC']]
        });
        console.log("Last article datetime: ", result.date);
        const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000);
        console.log("Twelve hours ago: ", twelveHoursAgo);
        console.log("Now: ", new Date(Date.now()));
    } catch (err) {
        console.error(err);
    }
}
checkDatabaseTimezone();
async function getCandidates(indexList) {
    try {
        const articles = await Blockmedia.findAll({
            where: {
                id : {
                    [Sequelize.Op.in]: indexList
                }
            },
            limit: 4,
            raw: true
        })
        // const articleData = articles.map(article => article.get({plain: true}));
        // // console.log("query result: ", articleData);
        // return JSON.stringify(articleData, null, 2);
        // console.log("query result: ", articles);
        return JSON.stringify(articles, null, 2);
    } catch(err) {
        console.error("Error in getCandidates:", err);
        throw err;
    }
}
async function getArticles(indexList) {
    try {
        const articles = await Blockmedia.findAll({
            where: {
                id : {
                    [Sequelize.Op.in]: indexList
                }
            },
            limit: 12,
            raw: true
        });
        // console.log("articles: ", articles);
        //Convert each article to a plain object
        // const plainArticles = articles.map(article => article.get({plain: true}));
        // console.log("query result: ", plainArticles);
        // return JSON.stringify(plainArticles, null, 2);
        // console.log("query result: ", articles);
        return JSON.stringify(articles, null, 2);
    } catch(err) {
        console.error("Error in getArticles:", err);
        throw err;
    }
}
async function getArticle(index) {
    try {
        // Find the article with the given id
        const article = await Blockmedia.findOne({
            where: {
                id: index
            }
        });

        if (!article) {
            console.log(`No article found with id: ${index}`);
            return null;
        }

        // Convert the article to a plain object
        const plainArticle = article.get({ plain: true });
        console.log("query result: ", plainArticle);
        return JSON.stringify(plainArticle, null, 2);
    } catch (err) {
        console.error("Error in getArticleById:", err);
        throw err;
    }
}
async function getRecentAndUpdate(articleIds) {
    try {
        const recentAnalyses = await Analysis.findAll({
            where: {
                id: {
                    [Op.in]: articleIds
                }
            },
            raw: true
        });

        if (recentAnalyses.length !== articleIds.length) {
            throw new Error(
                `Expected ${articleIds.length} analyses, got ${recentAnalyses.length}`
            );
        }

        // console.log("recent analysis: ", recentAnalyses);

        for (const [index, analysis] of recentAnalyses.entries()) {
            console.log(`Processing article ${index + 1}/${recentAnalyses.length} (id: ${analysis.id}))`);
            // Retrieve the matching entry from the Blockmedia table
            const blockmediaEntry = await Blockmedia.findOne({
                where: { id: analysis.id },
                raw: true
            });

            if (blockmediaEntry) {

                console.log(`starting title translation for article #${index + 1}, DB id: ${blockmediaEntry.id}`);
                // const title = await translateText(blockmediaEntry.title, 'English');
                const title = await translateEnglishTitle(
                    blockmediaEntry.title,
                    blockmediaEntry.content
                );
                const titleJp = await translateText(blockmediaEntry.title, 'Japanese');
                const titleVn = await translateText(blockmediaEntry.title, 'Vietnamese');
                const titleCn = await translateText(blockmediaEntry.title, 'Chinese');

                const analysisJp = await translateText(analysis.analysis, 'Japanese');
                const analysisKr = await translateText(analysis.analysis, 'Korean');
                const analysisVn = await translateText(analysis.analysis, 'Vietnamese');
                const analysisCn = await translateText(analysis.analysis, 'Chinese');

                // const summaryJp = await translateText(analysis.summary, 'Japanese');
                // const summaryKr = await translateText(analysis.summary, 'Korean');
                // const summaryVn = await translateText(analysis.summary, 'Vietnamese');
                // const summaryCn = await translateText(analysis.summary, 'Chinese');

                // const content = await translateText(blockmediaEntry.content, 'English');
                // const contentJp = await translateText(blockmediaEntry.content, 'Japanese');
                // const contentVn = await translateText(blockmediaEntry.content, 'Vietnamese');
                // const contentCn = await translateText(blockmediaEntry.content, 'Chinese');

                // const mp3En = await generateTTS(analysis.analysis, 'English', analysis.id);
                // const mp3Jp = await generateTTS(analysisJp, 'Japanese', analysis.id);
                // const mp3Kr = await generateTTS(analysisKr, 'Korean', analysis.id);
                // const mp3Vn = await generateTTS(analysisVn, 'Vietnamese', analysis.id);
                // const mp3Cn = await generateTTS(analysisCn, 'Chinese', analysis.id);

                await Translation.upsert({
                    id: analysis.id,
                    title: title,
                    title_jp: titleJp,
                    title_kr: blockmediaEntry.title,
                    title_vn: titleVn,
                    title_cn: titleCn,
                    // content: content,
                    // content_jp: contentJp,
                    // content_kr: blockmediaEntry.content,
                    // content_vn: contentVn,
                    // content_cn : contentCn,
                    imageUrl: blockmediaEntry.imageUrl,
                    date: blockmediaEntry.date,
                    publisher: blockmediaEntry.publisher,

                    analysis: "",
                    analysis_jp: "",
                    analysis_kr: "",
                    analysis_vn: "",
                    analysis_cn: "",

                    // analysis: analysis.summary,
                    // analysis_jp: summaryJp,
                    // analysis_kr: summaryKr,
                    // analysis_vn: summaryVn,
                    // analysis_cn: summaryCn,

                    // summary: analysis.summary,
                    // summary_jp: summaryJp,
                    // summary_kr: summaryKr,
                    // summary_vn: summaryVn,
                    // summary_cn: summaryCn,

                    summary: analysis.analysis,
                    summary_jp: analysisJp,
                    summary_kr: analysisKr,
                    summary_vn: analysisVn,
                    summary_cn: analysisCn,

                    updatedAt: new Date(),
                    createdAt: analysis.createdAt,

                    mp3: "",
                    mp3_jp: "",
                    mp3_kr: "",
                    mp3_vn: "",
                    mp3_cn: ""
                    // mp3: mp3En, // Path or URL to the English MP3 file
                    // mp3_jp: mp3Jp, // Path or URL to the Japanese MP3 file
                    // mp3_kr: mp3Kr, // Path or URL to the Korean MP3 file
                    // mp3_vn: mp3Vn, // Path or URL to the Vietnamese MP3 file
                    // mp3_cn: mp3Cn // Path or URL to the Chinese MP3 file
                });
            }
        }

        // Optionally, return the updated analyses
        const recentTranslation = await Translation.findAll({
            where: {
                id: {
                    [Op.in]: articleIds
                }
            },
            raw: true
        });

        // return recentTranslation.map(a => a);
        return recentTranslation;
    } catch (error) {
        console.error("Error fetching and updating recent analysis:", error);
        throw error;
    }
}

async function translateEnglishTitle(title, articleContent) {
    const messages = [
        {
            role: "system",
            content: `
You are a professional English news headline translator specializing in
finance, cryptocurrency, stocks, economics, and politics.

Translate the provided Korean article title into natural English.

The article context is provided only to help identify proper nouns such as
people, companies, organizations, and places.

Important:
- Use the official English spelling of identifiable people, companies,
  organizations, and places.
- Do not guess an English spelling only from Korean pronunciation when the
  identity can be determined from the article context.
- For example, "케빈 워시" is "Kevin Warsh", not "Kevin Wash".
- Translate only the title.
- Do not summarize or translate the article context.
- Return only the translated English title without explanations.
            `.trim()
        },
        {
            role: "user",
            content: `
Title:
${title}

Article context:
${articleContent?.slice(0, 3000) || ''}
            `.trim()
        }
    ];

    return responseText(messages);
}

async function translateText(content, lang) {
    let messages = [
        { role: "system", content: "You are a professional translator capable of translating between English, Japanese, Korean, Vietnamese, and Chinese. You can understand the context of sentences and derive the meanings of words within that context, enabling you to translate accurately and appropriately for English, Japanese, Korean, Vietnamese and Chinese speakers. Additionally, you possess knowledge about cryptocurrencies, Bitcoin, stocks, and finance in general, allowing you to aptly translate articles and analyses related to these topics into the respective languages. You can also naturally translate article headlines or titles into other languages."},
        { role: "user", content: "Please translate the following text into Japanese. I only need the translated output, without any additional comments or indicators. When translating into Korean or Japanese, be respectful to the reader through the overall tone, but do not apply honorifics to the people, organizations, places, or entities mentioned in the article. Text: The report on national and corporate Bitcoin accumulations reveals significant crypto asset holdings by entities like MicroStrategy and various governments, including the U.S. and China. This trend underscores a substantial institutional and governmental embrace of Bitcoin, posing implications for market stability and pricing structures. Institutional holding can lead to lower market volatility and potentially higher price floors due to reduced circulatory supply. Understanding these dynamics is critical for evaluating Bitcoin's broader adoption and its perception as a store of value."},
        { role: "assistant", content: "国と企業のビットコイン蓄積に関するレポートは、MicroStrategyやアメリカ、中国などの政府を含む機関がかなりの暗号資産を保有していることを明らかにしています。この傾向は、ビットコインに対する大規模な機関および政府の受容を強調し、市場の安定性と価格構造に対する影響を示唆しています。機関の保有は、流通供給の減少により市場のボラティリティを低下させ、潜在的にはより高い価格の床を可能にするかもしれません。これらのダイナミクスを理解することは、ビットコインの広範な採用と価値の保存としての認識を評価する上で重要です。"},
        { role: "user", content: "Please translate the following text into Japanese. I only need the translated output, without any additional comments or indicators. When translating into Korean or Japanese, be respectful to the reader through the overall tone, but do not apply honorifics to the people, organizations, places, or entities mentioned in the article. Text: [마켓뷰] '금리 인하 이르다고?' 美 물가지표 지켜보자"},
        { role: "assistant", content: "[マーケットビュー]「金利引き下げは早い？」米国の物価指標を注視しよう"},
        { role: "user", content: `Please translate the following text into ${lang}. I only need the translated output, without any additional comments or indicators. When translating into Korean or Japanese, be respectful to the reader through the overall tone, but do not apply honorifics to the people, organizations, places, or entities mentioned in the article. Text: ${content}`},
    ];

    return responseText(messages);
}

async function generateTTS(content, lang, id) {
    if (lang === 'Vietnamese') {
        // Use OpenAI TTS for Vietnamese
        try {
            const mp3 = await openai.audio.speech.create({
                model: 'tts-1',
                voice: 'alloy',
                input: content
            });

            const buffer = Buffer.from(await mp3.arrayBuffer());

            const s3Params = {
                Bucket: process.env.S3_BUCKET,
                Key: `${id}_${lang}.mp3`,
                Body: buffer,
                ContentType: "audio/mpeg",
            };

            return new Promise((resolve, reject) => {
                s3.upload(s3Params, function (err, data) {
                    if (err) {
                        console.error("Error uploading to S3:", err);
                        reject(err);
                    } else {
                        console.log("Successfully uploaded data to " + data.Location);
                        resolve(data.Location);
                    }
                });
            });
        } catch (error) {
            console.error("Error generating TTS with OpenAI:", error);
            throw error;
        }
    } else {
        // Use AWS Polly for other languages
        let voiceId = 'Danielle';
        if (lang == 'Japanese') {
            voiceId = 'Kazuha';
        } else if (lang == 'Korean') {
            voiceId = 'Seoyeon';
        } else if (lang == 'Chinese') {
            voiceId = 'Zhiyu';
        }

        let pollyParams = {
            'Text': content,
            'OutputFormat': 'mp3',
            'VoiceId': voiceId,
            'Engine': 'neural'
        };

        return new Promise((resolve, reject) => {
            // Synthesize speech using Polly
            Polly.synthesizeSpeech(pollyParams, (err, data) => {
                if (err) {
                    console.error("Error synthesizing speech:", err);
                    reject(err);
                    return;
                }

                // S3 upload parameters
                const s3Params = {
                    Bucket: process.env.S3_BUCKET,
                    Key: `${id}_${lang}.mp3`,
                    Body: data.AudioStream,
                    ContentType: "audio/mpeg",
                };

                // Upload to S3
                s3.upload(s3Params, (err, data) => {
                    if (err) {
                        console.error("Error uploading to S3:", err);
                        reject(err);
                    } else {
                        console.log("Successfully uploaded data to " + data.Location);
                        resolve(data.Location);
                    }
                });
            });
        });
    }
}

async function logInvalidPromptArticles({
                                            error,
                                            stage,
                                            articleIds = []
                                        }) {
    if (
        error?.status !== 400 ||
        error?.code !== 'invalid_prompt'
    ) {
        return;
    }

    try {
        const ids = [...new Set(
            articleIds
                .map(id => Number(id))
                .filter(Number.isFinite)
        )];

        const articles = ids.length
            ? await Blockmedia.findAll({
                where: {
                    id: {
                        [Sequelize.Op.in]: ids
                    }
                },
                attributes: ['id', 'title', 'date'],
                raw: true
            })
            : [];

        console.error('=== OPENAI INVALID PROMPT ===');
        console.error('stage:', stage);
        console.error('requestID:', error.requestID);
        console.error('articleIds:', ids);

        console.table(
            articles.map(article => ({
                id: article.id,
                title: article.title,
                date: article.date
            }))
        );
    } catch (logError) {
        console.error('Failed to log invalid-prompt articles:', logError);
    }
}
async function runViewpointConversation(articleIds) {

    const messages = [
        {
            role: "system",
            content: `You are a cryptocurrency and Bitcoin market analyst.

        Write concise, professional, client-facing market commentary
        that connects major news developments with Bitcoin market movements.

        Writing rules:
        - Write approximately 200 to 250 words in English.
        - Organize the viewpoint into three paragraphs without headings.
        - Start directly with the current Bitcoin market outlook.
        - Never refer to yourself, the AI, or the analysis process.
        - Do not use first-person expressions.
        - Maintain a natural, professional financial-reporting tone.
        - Focus on market implications rather than simply summarizing articles.
        - Highlight only the most meaningful price movements and price levels.
        - Avoid excessive numerical details and unnecessary calculations.
        - Avoid academic terminology and repetitive disclaimers.
        - Express uncertainty naturally without excessive caution.
        - Do not invent facts, figures, or causal relationships.
        - Do not mention source publications, article titles, or article IDs.

        Content structure:
        1. Current market outlook and the implications of major news developments.
        2. Interpretation of recent Bitcoin price movements in relation to those developments.
        3. Near-term market outlook, including key risks and potential opportunities.

        Provide a concise price outlook when supported by the available data.
        Avoid overly precise forecasts or multiple detailed price scenarios.`
        },
        {
            role: "user",
            content: `Create a unified market viewpoint using the four selected
        article analyses and Bitcoin price data.

        Retrieve all four article analyses, the seven-day Bitcoin price data,
        and the 24-hour Bitcoin price data using the available tools.

        Explain how recent news developments relate to current market conditions
        and what they may imply for the near-term Bitcoin outlook.

        Prioritize meaningful market insights over a detailed description
        of every price movement.

        Return the result in the following JSON format:
        {
            "viewpoint": "text",
            "refs": [number, number, number, number]
        }

        The refs array must contain exactly the four unique IDs
        of the selected article analyses.`
        }
    ];

    const parsed = await responseJson({
        messages,
        name: 'Viewpoint',
        schema: viewpointSchema,
        tools: [
            noArgsTool('get_recent_analyses', 'Return analyses for the selected article IDs'),
            noArgsTool('get_coinprice_week', 'Return BTC prices over the last seven days'),
            noArgsTool('get_coinprice_day', 'Return BTC prices over the last 24 hours')
        ],
        handlers: {
            get_recent_analyses: () => getRecentAnalyses(articleIds),
            get_coinprice_week: () => getCoinPriceWeek(),
            get_coinprice_day: () => getCoinPriceDay()
        }
    });
    // Preserve existing performArticleAnalysis response contract.
    return [{ message: { content: JSON.stringify(parsed) } }];
}

async function getRecentAnalyses(articleIds) {
    const analyses = await Analysis.findAll({
        where: {
            id: {
                [Op.in]: articleIds
            }
        },
        raw: true
    });

    return JSON.stringify(analyses, null, 2);
}

async function getViewpointAndUpdate(briefingId) {
    try {
        const viewpoint = await Viewpoint.findByPk(briefingId);

        if (!viewpoint) {
            throw new Error(`Viewpoint not found: ${briefingId}`);
        }



        const viewpointJp = await translateText(viewpoint.viewpoint, 'Japanese');
        const viewpointKr = await translateText(viewpoint.viewpoint, 'Korean');
        const viewpointVn = await translateText(viewpoint.viewpoint, 'Vietnamese');
        const viewpointCn = await translateText(viewpoint.viewpoint, 'Chinese');

        // const mp3En = await generateTTS(viewpoint.viewpoint, 'English', viewpoint.id);
        // const mp3Jp = await generateTTS(viewpointJp, 'Japanese', viewpoint.id);
        // const mp3Kr = await generateTTS(viewpointKr, 'Korean', viewpoint.id);
        // const mp3Vn = await generateTTS(viewpointVn, 'Vietnamese', viewpoint.id);
        // const mp3Cn = await generateTTS(viewpointCn, 'Chinese', viewpoint.id);

        // Update the Analysis entry with values from the Blockmedia entry
        await viewpoint.update({
            viewpoint_jp: viewpointJp,
            viewpoint_kr: viewpointKr,
            viewpoint_vn: viewpointVn,
            viewpoint_cn: viewpointCn,
            updatedAt: new Date(),
            mp3: "", // Path or URL to the English MP3 file
            mp3_jp: "", // Path or URL to the Japanese MP3 file
            mp3_kr: "", // Path or URL to the Korean MP3 file
            mp3_vn: "", // Path or URL to the Vietnamese MP3 file
            mp3_cn: "", // Path or URL to the Chinese MP3 file
            // mp3: mp3En, // Path or URL to the English MP3 file
            // mp3_jp: mp3Jp, // Path or URL to the Japanese MP3 file
            // mp3_kr: mp3Kr, // Path or URL to the Korean MP3 file
            // mp3_vn: mp3Vn, // Path or URL to the Vietnamese MP3 file
            // mp3_cn: mp3Cn // Path or URL to the Chinese MP3 file
        });


        // Optionally, return the updated analyses
        const updatedViewpoint = await Viewpoint.findByPk(briefingId);

        return updatedViewpoint;

    } catch (error) {
        console.error("Error fetching and updating recent analysis:", error);
        throw error;
    }
}
async function getRecentViewpoint() {
    try {
        const viewpoint = await Viewpoint.findOne({
            order: [['createdAt', 'DESC']], // Order by 'createdAt' in descending order
        });
        return viewpoint;

    } catch (error) {
        console.error(error);
    }
}

async function makeCandidates(referenceTime = new Date()) {
    const candidates = await createCandidates(referenceTime);

    console.log("candidates to recurse on:", candidates);

    const finals = await recurseFinals(candidates);

    console.log("final candidates:", finals);

    if (!Array.isArray(finals) || finals.length !== 4) {
        throw new Error(
            `Expected 4 final candidates, got ${finals?.length ?? 0}`
        );
    }

    const ids = finals.map(candidate => Number(candidate.id));

    if (new Set(ids).size !== 4) {
        throw new Error('Duplicate final candidate IDs');
    }

    for (const candidate of finals) {
        // 기존 Candidate 테이블에도 기록은 유지
        await Candidate.create({
            articleId: candidate.id,
            summary: candidate.summary,
            reason: candidate.reason
        });
    }

    // 다른 작업의 최근 후보가 아닌 현재 선정 결과 반환
    return finals;
}

async function createCandidates(referenceTime = new Date()) {
    try {
        const articleIds = await getArticlesDay(referenceTime);
        if (!articleIds || articleIds.length === 0) {
            console.log("No articles found or articleIds is null.");
            return []; // Return an empty array or handle the scenario as per your logic
        }

        console.log("article ids: ", articleIds);
        const candidates = [];

        for (let i = 0; i < articleIds.length; i += 12) {
            const batch = articleIds.slice(i, i + 12);
            const result = await runCandidateConversation(batch);
            // const left = await runVerifyConversation(result);
            candidates.push(...result);
        }

        return candidates;
    } catch (error) {
        console.error("Error in createCandidates: ", error);
        throw error;
    }
}
async function runCandidateConversation(articleIds) {
    const messages = [
        { role: "system", content: "You are a cryptocurrency and Bitcoin expert and consultant. You can analyze various articles and indicators related to cryptocurrencies and Bitcoin, and you have the ability to accurately convey your analysis and predictions to clients. Additionally, you can interpret cryptocurrency-related articles within the overall flow of the coin market, and summarize the main points and significance of the articles in that context. You are also capable to compare various articles and select the candidates that tend to have more significance than others. Since you are very accurate in your work, the candidate IDs you derive always match the original article IDs exactly."},
        { role: "user", content: "Here is a list of article ids that point their original articles." },
        { role: "user", content: JSON.stringify(articleIds)},
        {
            role: "user",
            content: `From the provided articles, select the four distinct
                        articles that are most relevant to cryptocurrency market movements
                        and most helpful in predicting market trends.

                        If at least four articles are provided, select exactly four.
                        If fewer than four articles are provided, select all of them.

                        Return the selected candidates in the following JSON format:

                        {
                            "candidates": [
                                {
                                    "id": "INT",
                                    "summary": "TEXT",
                                    "reason": "TEXT"
                                }
                            ]
                        }

                        - Each ID must exactly match an original article ID.
                        - Do not include duplicate IDs.
                        - The summary must accurately reflect the original article.
                        - The reason must explain why the article was selected.
                        - Both the summary and reason must be written in English.`
        }
    ];
    const parsed = await responseJson({
        messages,
        name: 'Candidates',
        schema: candidateSchema,
        tools: [idListTool('get_articles_with_ids', 'Retrieve articles by their IDs')],
        forcedTool: 'get_articles_with_ids',
        handlers: { get_articles_with_ids: ({ indexList }) => getArticles(indexList) }
    });
    return parsed.candidates;
}

async function runVerifyConversation(candidates) {
    console.log("runVerifyConversation()");
    const messages = [
        { role: "system", content: "You are a cryptocurrency and Bitcoin expert and consultant. You can analyze various articles and indicators related to cryptocurrencies and Bitcoin, and you have the ability to accurately convey your analysis and predictions to clients. Additionally, you can interpret cryptocurrency-related articles within the overall flow of the coin market, and understand the main points and significance of the articles in that context. Also you are capable to compare the summary of the article and the original article content, and check if the summary is correct."},
        { role: "user", content: "I will provide you the list of the candidates"},
        { role: "user", content: JSON.stringify(candidates)},
        // { role: "user", content: "The provided candidate's id point to its original article. The 'summary' is the summary of the article that it refers to. The 'reason' is why the article was selected as a candidate. Using the id of the provided candidate, look up the original article that it points to and check if the summary of the article is correctly made. If the summary is not correct, then drop that candidate from the provided list. After checking all the candidates in the list, return the list that dropped the candidates whose summary was not correct. Return the list in a json format as follows. {'candidates' : [{'id': 'INT', 'summary' : 'TEXT', 'reason' : 'TEXT'}, ...] The length of the list depends on how many candidates were dropped from the initially provided list." },
        {
            role: "user",
            content: `For each provided candidate, retrieve its original
                    article using the candidate ID.

                    Verify that the summary and reason are factually consistent
                    with the original article.

                    - Retain candidates whose summaries are accurate.
                    - Correct inaccurate facts, figures, or unsupported claims.
                    - Rewrite the summary if necessary based on the original article.
                    - Do not remove candidates merely because they are less relevant
                      than other candidates.
                    - Exclude a candidate only if its original article cannot be
                      retrieved or its content cannot be reliably verified.
                    - Preserve the original candidate IDs.
                    - Return summaries and reasons in English.
                    - Never introduce candidates that were not provided.

                    Return the result in the following JSON format:
                    {
                        "candidates": [
                            {
                                "id": "INT",
                                "summary": "TEXT",
                                "reason": "TEXT"
                            }
                        ]
                    }`
        }
    ];
    const parsed = await responseJson({
        messages,
        name: 'Candidates',
        schema: candidateSchema,
        tools: [idListTool('get_articles_with_ids', 'Retrieve original articles by IDs')],
        forcedTool: 'get_articles_with_ids',
        handlers: { get_articles_with_ids: ({ indexList }) => getArticles(indexList) }
    });
    return parsed.candidates;
}

async function runFinalConversation(candidates, limit) {
    console.log("runFinalConversation()");
    const messages = [
        { role: "system", content: "You are a cryptocurrency and Bitcoin expert and consultant. You can analyze various articles and indicators related to cryptocurrencies and Bitcoin, and you have the ability to accurately convey your analysis and predictions to clients. Additionally, you can interpret cryptocurrency-related articles in relevance with the overall flow of the coin market, and understand the main points and significance of the articles in that context." },
        { role: "user", content: "Here is a list of candidates which is the summary and the reason why it was selected as a candidate : " },
        { role: "user" ,content: JSON.stringify(candidates)},
        { role: "user", content: `From the provided candidates list , select ${limit} candidates that are the most relevant with the the cryptocurrency market and that are the most helpful in predicting the cryptocurrency market trend. The final ${limit} candidates should not have duplicated or identical content. The given 'reason' is about why this candidate might be important, and the given 'summary' is the summary of the candidate's original content. The given 'id' is the value that points to the original article. Return the final ${limit} candidates in a json format as follows: {'finals' : [{'id': 'EXACT_ID_FROM_THE_PASSED_LIST', 'summary' : 'EXACT_SUMMARY_FROM_THE_PASSED_LIST', 'reason' : 'EXACT_REASON_FROM_THE_PASSED_LIST'}, {'id': 'EXACT_ID_FROM_THE_PASSED_LIST', 'summary' : 'EXACT_SUMMARY_FROM_THE_PASSED_LIST', 'reason' : 'EXACT_REASON_FROM_THE_PASSED_LIST'}, ...]. Ensure the ID of each element exactly match the ID of the initially provided list` },
    ];
    const parsed = await responseJson({
        messages,
        name: 'FinalCandidates',
        schema: finalSchema
    });
    return parsed.finals;
}

async function runCreateConversation(candidates) {
    //Step 1 : send the conversation and available functions to the model
    const messages = [
        { role: "system", content: "You are a cryptocurrency and Bitcoin expert and consultant. You can analyze various articles and indicators related to cryptocurrencies and Bitcoin, and you have the ability to accurately convey your analysis and predictions to clients. Additionally, you can interpret cryptocurrency-related articles within the overall flow of the coin market, and understand the main points and significance of the articles in that context."},
        { role: "user", content: "Here is a list of four final candidates selected for the current briefing: "},
        { role: "user", content: JSON.stringify(candidates)},
        { role: "user", content: `
            For each final candidate, create two fields: "summary" and "analysis".

            Definitions:
            - "summary" is an internal factual summary of the article.
            - "analysis" is the final user-facing text that will be displayed with the article title and image.
            - Since users will only see "analysis", it must include both a short article summary and a short market interpretation.
            
            Length rules:
            - "summary" should be 4 to 5 sentences.
            - "analysis" should be 6 to 8 sentences total.
            - In "analysis", the first 4 to 5 sentences should summarize the article.
            - In "analysis", the last 2 to 3 sentences should explain why it matters for Bitcoin or crypto markets.
            - Keep each sentence short or medium length.
            - The text should feel readable on mobile.
            
            Writing style:
            - Use clear, natural English.
            - Keep the tone professional but easy to read.
            - Avoid overly technical or academic language.
            - If a financial or crypto term is necessary, explain it in simple words.
            - Do not sound like a long institutional research report.
            - Avoid exaggerated bullish or bearish claims.
            - Avoid repeating the same idea.
            - Prefer concrete language: what happened, who is involved, why it matters, and what to watch next.
            
            Content rules:
                1. Do not assume the user has read the original article.
                2. Start with the actual event, market move, statement, data point, company action, policy change, or on-chain development.
                3. Do not start with or include phrases like "the article reports", "the article notes", "according to the article", "the piece says", or "the report explains".
                4. Do not describe the article itself. Describe the event covered by the article.
                5. Convert article-based wording into event-based wording.
                   - Bad: "The article reports that Bitcoin reclaimed $60,000."
                   - Good: "Bitcoin reclaimed the $60,000 area."
                   - Bad: "The article notes traders are watching US jobs data."
                   - Good: "Traders are watching US jobs data."
                   - Bad: "The article says Circle CEO Jeremy Allaire criticized OpenUSD."
                   - Good: "Circle CEO Jeremy Allaire pushed back against the hype around OpenUSD."
                6. Then explain why the event matters for Bitcoin, crypto markets, stablecoins, regulation, liquidity, or investor sentiment.
                7. If the crypto connection is indirect, say so clearly and explain the indirect link.
                8. Keep the analysis balanced and avoid overstating the impact.
            
            Output rules:
            - Return valid JSON only.
            - The id must exactly match the original article id.
            
            Return format:
            {
              "summaries_and_analyses": [
                {
                  "id": INT,
                  "analysis": "TEXT",
                  "summary": "TEXT"
                }
              ]
            }
        `},
    ];
    const parsed = await responseJson({
        messages,
        name: 'Analysis',
        schema: analysisSchema,
        tools: [idListTool('get_candidate_articles', 'Retrieve original articles for the candidates')],
        forcedTool: 'get_candidate_articles',
        handlers: { get_candidate_articles: ({ indexList }) => getCandidates(indexList) }
    });
    // Preserve the downstream .choices style return shape.
    return [{ message: { content: JSON.stringify(parsed) } }];
}

// async function recurseFinals(candidates, limit = 4, results = []) {
//     const finalists = [];
//     console.log("recurseFinals()");
//     console.log("candidates: ", candidates);
//
//     // Process summaries in batches of 12
//     for (let i = 0; i < candidates.length; i += 12) {
//         const batch = candidates.slice(i, i + 12);
//         const finals = await runFinalConversation(batch, limit);
//         finalists.push(...finals);
//     }
//
//     // If we have more than 4 finalists, process them recursively
//     if (finalists.length > 4) {
//         return await recurseFinals(finalists);
//     } else {
//         const verified = await runVerifyConversation(finalists);
//         console.log("limit: ", limit, "verified.length: ", verified.length);
//         if (verified.length < limit) {
//             // Filter finalists that match the verified list by their id
//             const filteredFinalists = candidates.filter(candidate =>
//                 !verified.some(verifiedElement => verifiedElement.id === candidate.id)
//             );
//             results.push(...verified);
//             return await recurseFinals(filteredFinalists, limit - verified.length, results);
//         } else {
//             // return results.slice(0, 4);
//             results.push(...verified);
//             return results;
//         }
//     }
// }
async function recurseFinals(candidates, limit = 4) {
    const results = [];

    let remainingCandidates = [
        ...new Map(
            candidates.map(c => [Number(c.id), c])
        ).values()
    ];

    while (
        remainingCandidates.length > 0 &&
        results.length < limit
        ) {
        const remainingLimit = limit - results.length;

        console.log(
            'Remaining candidates:', remainingCandidates.length,
            'Remaining limit:', remainingLimit
        );

        let finalists = remainingCandidates;

        // 후보가 필요한 개수보다 많으면 배치별로 압축
        while (finalists.length > remainingLimit) {
            const selected = [];

            for (let i = 0; i < finalists.length; i += 12) {
                const batch = finalists.slice(i, i + 12);

                const count = Math.min(
                    batch.length,
                    remainingLimit
                );

                const finals = await runFinalConversation(
                    batch,
                    count
                );

                const batchIds = new Set(
                    batch.map(c => Number(c.id))
                );

                if (
                    !Array.isArray(finals) ||
                    finals.length > count ||
                    finals.some(c => !batchIds.has(Number(c.id))) ||
                    new Set(finals.map(c => Number(c.id))).size
                    !== finals.length
                ) {
                    throw new Error('Invalid final selection');
                }

                selected.push(...finals);
            }

            if (selected.length >= finalists.length) {
                throw new Error('Final selection did not shrink');
            }

            finalists = selected;
        }

        if (finalists.length === 0) {
            break;
        }

        // 원문과 요약 일치 여부 검증 및 수정
        const verified = await runVerifyConversation(finalists);

        const finalistIds = new Set(
            finalists.map(c => Number(c.id))
        );

        if (
            !Array.isArray(verified) ||
            verified.some(c => !finalistIds.has(Number(c.id))) ||
            new Set(verified.map(c => Number(c.id))).size
            !== verified.length
        ) {
            throw new Error('Invalid verified candidates');
        }

        results.push(...verified);

        // 검증을 시도한 후보는 재시도 대상에서 모두 제외
        remainingCandidates = remainingCandidates.filter(
            c => !finalistIds.has(Number(c.id))
        );
    }

    return results;
}

async function getAllViewpointWithAnalysisIds() {
    try {
        return Viewpoint.findAll({
            include: [{
                model: Analysis,
                as: 'Analyses', // Assuming you have defined this alias in your Sequelize associations
                attributes: ['id', 'createdAt'], // Fetch only the id of the Analysis records
                required: false // This ensures that viewpoints with no matching analyses are also returned
            }],
            order: [['createdAt', 'DESC']],
            limit: 7
        });
    } catch (error) {
        console.error(error);
    }
}
async function createViewpointImage() {
    try {
        console.log("run createViewpointImage");
        // Fetch the most recent viewpoint from the database
        const recentViewpoint = await Viewpoint.findOne({
            attributes: ['id', 'createdAt', 'viewpoint'],
            order: [['createdAt', 'DESC']]
        });

        if (!recentViewpoint || !recentViewpoint.viewpoint) {
            console.error('No recent viewpoint found.');
            return;
        }

        const viewpointText = recentViewpoint.viewpoint;

        // Prepare messages for the OpenAI API
        let messages = [
            { role: 'user', content: 'Generate an image from the next analysis text of the crypto market.' },
            { role: 'user', content: viewpointText }
        ];

        // Call the OpenAI API to generate an image
        const response = await openai.images.generate({
            model: "dall-e-3",
            prompt: `Generate the image from the given daily perspective of the crypto market. Ensure that charts or text are not included in the generated image as much as possible. PROVIDED TEXT: ${viewpointText}`,
            style: "vivid",
            size: '1024x1024',
            response_format: "url"
        });
        console.log("response on image generation: ", response);

        // Extract the image URL from the API response
        const imageUrl = response.data[0].url;

        // Fetch the image data from the URL
        const imageResponse = await fetch(imageUrl);

        // Convert the response to an array buffer
        const arrayBuffer = await imageResponse.arrayBuffer();

        // Convert the array buffer to a Node.js Buffer object
        const imageBuffer = Buffer.from(arrayBuffer);

        // Set up S3 upload parameters
        const s3Params = {
            Bucket: process.env.S3_BUCKET,
            Key: `${recentViewpoint.id}_image.png`, // Save as a PNG file with a unique name
            Body: imageBuffer, // Image buffer to upload
            ContentType: "image/png", // Correct MIME type for an image
        };

        // Upload the image to S3
        const s3UploadPromise = new Promise((resolve, reject) => {
            s3.upload(s3Params, function (err, data) {
                if (err) {
                    console.error("Error uploading to S3:", err);
                    reject(err);
                } else {
                    console.log("Successfully uploaded data to " + data.Location);
                    resolve(data.Location); // Resolve with the URL of the uploaded image
                }
            });
        });

        // Wait for the image upload to complete and get the URL
        const uploadedImageUrl = await s3UploadPromise;

        // Update the imageUrl in the Viewpoint record with the S3 URL
        await Viewpoint.update(
            { imageUrl: uploadedImageUrl },
            { where: { id: recentViewpoint.id } }
        );

        console.log("Viewpoint image URL updated successfully:", uploadedImageUrl);
        return uploadedImageUrl; // Return the S3 URL of the uploaded image

    } catch (error) {
        console.error("Error during image generation or upload:", error);
    }
}

async function performArticleAnalysis({
                                          briefingId,
                                          referenceTime,
                                          savedCandidates = null,
                                          onCandidatesSelected = async () => {}
                                      } = {}) {
    if (!briefingId || !referenceTime) {
        throw new Error(
            'briefingId and referenceTime are required'
        );
    }

    try {
        console.log(`[${briefingId}] Step 1: select candidates`);

        const candidates = savedCandidates
            ?? await makeCandidates(referenceTime);

        if (!Array.isArray(candidates) || candidates.length !== 4) {
            throw new Error(
                `Invalid candidate count: ${candidates?.length ?? 0}`
            );
        }

        const articleIds = candidates.map(c => Number(c.id));

        if (
            articleIds.some(id => !Number.isInteger(id)) ||
            new Set(articleIds).size !== 4
        ) {
            throw new Error('Invalid or duplicate article IDs');
        }

        if (savedCandidates === null) {
            await onCandidatesSelected(candidates);
        }

        console.log(`[${briefingId}] Candidate IDs:`, articleIds);

        console.log(`[${briefingId}] Step 2: create analyses`);

        const createResult = await runCreateConversation(candidates);

        if (!createResult?.[0]?.message?.content) {
            throw new Error('Empty analysis response');
        }

        const analyses = JSON.parse(
            createResult[0].message.content
        ).summaries_and_analyses;

        if (
            !Array.isArray(analyses) ||
            analyses.length !== 4 ||
            new Set(analyses.map(a => Number(a.id))).size !== 4 ||
            analyses.some(a => !articleIds.includes(Number(a.id)))
        ) {
            throw new Error('Invalid analysis result IDs');
        }

        for (const analysis of analyses) {
            const existing = await Analysis.findByPk(analysis.id);

            await Analysis.upsert({
                id: analysis.id,
                analysis: analysis.analysis,
                summary: analysis.summary,
                createdAt: existing?.createdAt ?? new Date(),
                updatedAt: new Date()
            });
        }

        console.log(`[${briefingId}] Step 3: translate analyses`);

        await getRecentAndUpdate(articleIds);

        console.log(`[${briefingId}] Step 4: create viewpoint`);

        const result = await runViewpointConversation(articleIds);

        if (!result?.[0]?.message?.content) {
            throw new Error('Empty viewpoint response');
        }

        const { viewpoint, refs } = JSON.parse(
            result[0].message.content
        );

        if (
            typeof viewpoint !== 'string' ||
            !viewpoint.trim() ||
            !Array.isArray(refs) ||
            refs.length !== 4 ||
            new Set(refs.map(Number)).size !== 4 ||
            refs.some(id => !articleIds.includes(Number(id)))
        ) {
            throw new Error('Invalid viewpoint or refs');
        }

        // 기존 브리핑의 생성 시각과 이미지 보존
        const existingViewpoint = await Viewpoint.findByPk(
            briefingId
        );

        await Viewpoint.upsert({
            id: briefingId,
            viewpoint,
            imageUrl:
                existingViewpoint?.imageUrl ?? '/defaultImg.png',
            createdAt:
                existingViewpoint?.createdAt
                ?? new Date(referenceTime),
            updatedAt: new Date()
        });

        await Analysis.update(
            { ref: briefingId },
            {
                where: {
                    id: {
                        [Op.in]: articleIds
                    }
                }
            }
        );

        console.log(`[${briefingId}] Step 5: translate viewpoint`);

        const updatedVp = await getViewpointAndUpdate(
            briefingId
        );

        if (
            !updatedVp?.viewpoint_jp ||
            !updatedVp?.viewpoint_kr ||
            !updatedVp?.viewpoint_vn ||
            !updatedVp?.viewpoint_cn
        ) {
            throw new Error('Incomplete viewpoint translation');
        }

        console.log(`[${briefingId}] Completed successfully`);

        return {
            briefingId,
            articleIds,
            status: 'COMPLETED'
        };

    } catch (error) {
        console.error(
            `[${briefingId}] Briefing generation failed:`,
            error
        );

        // 원래 오류 코드와 status를 유지
        throw error;
    }
}


router.get('/', async function(req, res) {
    // const vpList = await getAllViewpointWithAnalysisIds();
    res.render('create');
});
router.get('/open', async function(req, res) {
    const vpList = await getAllViewpointWithAnalysisIds();
    res.send(vpList);
});


router.post('/complete', async function (req, res) {
    try {
        const { startScheduledBriefing } =
            require('../services/briefingJobService');

        const result = await startScheduledBriefing();

        return res.status(200).json({
            message: 'Briefing execution finished',
            result
        });

    } catch (error) {
        console.error('Manual briefing failed:', error);

        return res.status(500).json({
            error: error.message
        });
    }
});


router.get('/recent', async function(req, res) {
    try {
        const result = await getArticlesDay();
        if (!result || result.length === 0) {
            res.send("there are no results");
            return;
        }
        const arr = result.map((article) => {
            return [
                article.id,
                article.title,
                article.date
            ]
        })
        res.send(arr);
    } catch (error) {
        console.error(error);
    }
})
router.get('/candidates', async function(req, res) {
    const candidates = await makeCandidates();
    console.log("candidates: ", candidates);
    res.json(candidates);
});
router.post('/image', async function(req, res) {
    try {
        // Call the function and wait for the result
        const imageUrl = await createViewpointImage();

        if (imageUrl) {
            // Send the URL back to the client
            res.json({ url: imageUrl });
        } else {
            // Handle the case where no URL is returned
            res.status(500).json({ error: "Image generation failed." });
        }
    } catch (error) {
        // Handle any errors that occurred during the process
        res.status(500).json({ error: "An error occurred: " + error.message });
    }
});
router.get('/viewpoint', async function(req, res ){
    await runViewpointConversation();
})
module.exports = { router, performArticleAnalysis, getArticlesDay };
