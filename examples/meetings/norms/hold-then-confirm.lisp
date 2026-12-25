(norm hold-then-confirm
  :description "The client asks the server for a meeting about a topic. The server offers slots, and the client returns every option it can attend. The server holds the request and gives a delay in seconds. The client checks back after that delay using its host's scheduling tools. The server then books and confirms a selected slot, offers revised slots, or explains why the request cannot be completed. At most two offers occur in one request.")

(message request
  :sender client
  (field topic :type string :min-length 1 :max-length 300
    :description "The subject to discuss. Dates that belong to the subject are allowed; meeting times, availability and counteroffers are not.")
  (effect
    (start-instance)
    (set offer-due)))

(message propose
  :sender server
  :max-per-instance 2
  (field options :type list :min-items 2 :max-items 3 :format date-time)
  (field length :type string :format duration)
  (precondition offer-due)
  (effect
    (clear offer-due)
    (clear decision-due)
    (set offered ?options)))

(message accept-proposal
  :sender client
  (field available :type list :min-items 1 :format date-time)
  (precondition (subset ?available offered))
  (effect
    (clear offered)
    (set hold-due)
    (set available ?available)))

(message reject-proposal
  :sender client
  (precondition offered)
  (effect
    (clear offered)
    (set offer-due)))

(message agree
  :sender server
  (field recheck-after :type integer :minimum 5 :maximum 60
    :description "Seconds before the client checks back.")
  (precondition hold-due)
  (effect
    (clear hold-due)
    (set wait-seconds ?recheck-after)))

(message query-if
  :sender client
  (precondition (elapsed wait-seconds))
  (effect
    (clear wait-seconds)
    (set decision-due)
    (set offer-due)))

(message confirm
  :sender server
  (field slot :type string :format date-time)
  (precondition (and decision-due (member ?slot available)))
  (effect
    (end-instance)))

(message failure
  :sender server
  (field reason :type string :min-length 1 :max-length 300
    :description "Why this request cannot be completed or needs the attention of the server's owner. It does not tell the client to start a new request to get around the offer limit.")
  (effect
    (end-instance)))

(message not-understood
  :sender either
  (field reason :type string :min-length 1
    :description "What was wrong with the message it answers or with the order of messages. It carries no counteroffer and no availability.")
  (effect
    (clear offered)
    (clear hold-due)
    (clear wait-seconds)
    (clear decision-due)
    (set offer-due)))
